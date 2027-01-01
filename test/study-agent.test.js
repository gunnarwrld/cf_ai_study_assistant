import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  StudyAgent,
  LEGACY_ERROR_REPLY,
  MAX_STORED_MESSAGES,
  SYSTEM_PROMPT,
} from "../worker/study-agent.js";

function createStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    async get(key) {
      return data.has(key) ? structuredClone(data.get(key)) : undefined;
    },
    async put(key, value) {
      data.set(key, structuredClone(value));
    },
  };
}

function createAgent({ storage, aiRun, env = {} } = {}) {
  const store = storage || createStorage();
  const agent = new StudyAgent(
    { storage: store },
    {
      AI: { run: aiRun || (async () => ({ response: "A helpful answer." })) },
      MAX_CONTEXT_CHARS: "12000",
      ...env,
    }
  );
  return { agent, storage: store };
}

function chatRequest(message) {
  return new Request("https://example.test/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message }),
  });
}

async function readJson(response) {
  return {
    status: response.status,
    body: await response.json(),
  };
}

function installWebSocketPair() {
  const sockets = [];
  class FakeSocket {
    constructor() {
      this.listeners = {};
      this.sent = [];
      sockets.push(this);
    }
    accept() {}
    addEventListener(type, fn) {
      this.listeners[type] = fn;
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
  }
  globalThis.WebSocketPair = class {
    constructor() {
      this.client = new FakeSocket();
      this.server = new FakeSocket();
    }
  };
  return sockets;
}

async function openTestSocket(agent) {
  const sockets = installWebSocketPair();
  try {
    await agent.handleWebSocket(
      new Request("https://example.test/chat", {
        headers: { Upgrade: "websocket" },
      })
    );
  } catch (error) {
    if (!String(error.message).includes("200 to 599")) throw error;
  }
  return sockets[1];
}

async function waitForSocketMessage(server, count = 1) {
  for (let i = 0; i < 50; i++) {
    if (server.sent.length >= count) return server.sent;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for WebSocket reply");
}

describe("StudyAgent chat turns", () => {
  it("stores the user and assistant messages together after a successful turn", async () => {
    const { agent, storage } = createAgent();
    const result = await agent.handleMessage("What is DNA?");

    assert.equal(result.ok, true);
    assert.equal(result.response, "A helpful answer.");

    const history = await storage.get("chatHistory");
    assert.equal(history.length, 2);
    assert.equal(history[0].role, "user");
    assert.equal(history[0].content, "What is DNA?");
    assert.equal(history[1].role, "assistant");
    assert.equal(history[1].content, "A helpful answer.");
    assert.equal(typeof history[1].content, "string");
  });

  it("returns 409 when a second turn starts while the first is in flight", async () => {
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    let started;
    const firstStarted = new Promise((resolve) => {
      started = resolve;
    });

    const { agent, storage } = createAgent({
      aiRun: async () => {
        started();
        await held;
        return { response: "First answer" };
      },
    });

    const first = agent.handleMessage("first question");
    await firstStarted;
    const second = await agent.handleMessage("second question");

    assert.deepEqual(second, {
      ok: false,
      status: 409,
      code: "turn_in_progress",
    });

    release();
    const firstResult = await first;
    assert.equal(firstResult.ok, true);

    const history = await storage.get("chatHistory");
    assert.equal(history.length, 2);
    assert.equal(history[0].content, "first question");
    assert.equal(history[1].content, "First answer");
  });

  it("returns HTTP 409 for a concurrent REST chat request", async () => {
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    let started;
    const firstStarted = new Promise((resolve) => {
      started = resolve;
    });

    const { agent, storage } = createAgent({
      aiRun: async () => {
        started();
        await held;
        return { response: "Held answer" };
      },
    });

    const firstPromise = agent.fetch(chatRequest("tab one"));
    await firstStarted;
    const second = await readJson(await agent.fetch(chatRequest("tab two")));

    assert.equal(second.status, 409);
    assert.deepEqual(second.body, { error: "turn_in_progress" });

    release();
    const first = await readJson(await firstPromise);
    assert.equal(first.status, 200);
    assert.equal(first.body.response, "Held answer");

    const history = await storage.get("chatHistory");
    assert.deepEqual(
      history.map((msg) => msg.content),
      ["tab one", "Held answer"]
    );
  });

  it("does not store anything when AI.run throws", async () => {
    const existing = [
      { role: "user", content: "hello", timestamp: 1 },
      { role: "assistant", content: "hi", timestamp: 2 },
    ];
    const storage = createStorage({ chatHistory: existing });
    const { agent } = createAgent({
      storage,
      aiRun: async () => {
        throw new Error("model exploded with secret details");
      },
    });

    const response = await readJson(await agent.fetch(chatRequest("next")));
    assert.equal(response.status, 502);
    assert.deepEqual(response.body, { error: "ai_unavailable" });
    assert.equal(JSON.stringify(response.body).includes("secret"), false);

    const history = await storage.get("chatHistory");
    assert.deepEqual(history, existing);
    assert.equal(
      history.some((msg) => msg.content === LEGACY_ERROR_REPLY),
      false
    );
  });

  it("treats an empty model string as a failure and leaves history unchanged", async () => {
    const storage = createStorage({ chatHistory: [] });
    const { agent } = createAgent({
      storage,
      aiRun: async () => ({ response: "" }),
    });

    const response = await readJson(await agent.fetch(chatRequest("empty?")));
    assert.equal(response.status, 502);
    assert.deepEqual(response.body, { error: "ai_unavailable" });
    assert.deepEqual(await storage.get("chatHistory"), []);
  });

  it("treats a missing response field as a failure and never stores an object", async () => {
    const storage = createStorage({ chatHistory: [] });
    const { agent } = createAgent({
      storage,
      aiRun: async () => ({ usage: { tokens: 3 } }),
    });

    const result = await agent.handleMessage("object reply?");
    assert.equal(result.ok, false);
    assert.equal(result.code, "ai_unavailable");
    assert.deepEqual(await storage.get("chatHistory"), []);
  });

  it("does not send legacy fallback replies to the model", async () => {
    let captured;
    const storage = createStorage({
      chatHistory: [
        { role: "user", content: "Explain osmosis", timestamp: 1 },
        { role: "assistant", content: LEGACY_ERROR_REPLY, timestamp: 2 },
      ],
    });
    const { agent } = createAgent({
      storage,
      aiRun: async (_model, payload) => {
        captured = payload.messages;
        return { response: "Osmosis is the movement of water." };
      },
    });

    await agent.handleMessage("Can you explain that again?");

    const contents = captured.map((msg) => msg.content);
    assert.equal(contents.includes(LEGACY_ERROR_REPLY), false);
    assert.equal(contents.includes("Explain osmosis"), true);
    assert.equal(contents.at(-1), "Can you explain that again?");
    assert.equal(captured[0].content, SYSTEM_PROMPT);
  });

  it("keeps the assembled prompt under MAX_CONTEXT_CHARS for long history", async () => {
    let captured;
    const history = Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `${i}`.padEnd(2000, "y"),
      timestamp: i,
    }));
    const storage = createStorage({ chatHistory: history });
    const { agent } = createAgent({
      storage,
      env: { MAX_CONTEXT_CHARS: "12000" },
      aiRun: async (_model, payload) => {
        captured = payload.messages;
        return { response: "Trimmed context answer" };
      },
    });

    await agent.handleMessage("newest user question");

    const chars = captured.reduce((sum, msg) => sum + msg.content.length, 0);
    assert.ok(chars <= 12000);
    assert.equal(captured.at(-1).content, "newest user question");
  });

  it("returns 400 for invalid JSON", async () => {
    const { agent } = createAgent();
    const response = await agent.fetch(
      new Request("https://example.test/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{not-json",
      })
    );
    const parsed = await readJson(response);
    assert.equal(parsed.status, 400);
    assert.deepEqual(parsed.body, { error: "invalid_json" });
  });

  it("does not restore cleared history when a turn finishes after clear", async () => {
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    let started;
    const firstStarted = new Promise((resolve) => {
      started = resolve;
    });

    const existing = [
      { role: "user", content: "old question", timestamp: 1 },
      { role: "assistant", content: "old answer", timestamp: 2 },
    ];
    const storage = createStorage({ chatHistory: existing });
    const { agent } = createAgent({
      storage,
      aiRun: async () => {
        started();
        await held;
        return { response: "late answer" };
      },
    });

    const turn = agent.handleMessage("question during clear");
    await firstStarted;
    await agent.clearHistory();
    assert.deepEqual(await storage.get("chatHistory"), []);

    release();
    const result = await turn;
    assert.equal(result.ok, true);

    const history = await storage.get("chatHistory");
    assert.equal(
      history.some((msg) => msg.content === "old question"),
      false
    );
    assert.equal(
      history.some((msg) => msg.content === "old answer"),
      false
    );
  });

  it("appends a turn and then clears history", async () => {
    const { agent, storage } = createAgent();
    await agent.handleMessage("store this");

    const afterAppend = await storage.get("chatHistory");
    assert.equal(afterAppend.length, 2);
    assert.equal(afterAppend[0].content, "store this");

    const cleared = await agent.clearHistory();
    assert.equal(cleared.success, true);
    assert.deepEqual(await storage.get("chatHistory"), []);
    assert.deepEqual(await agent.getChatHistory(), []);
  });

  it("returns a clean error when the AI binding is missing", async () => {
    const storage = createStorage({ chatHistory: [] });
    const { agent } = createAgent({
      storage,
      env: { AI: undefined },
    });

    const parsed = await readJson(await agent.fetch(chatRequest("hello")));
    assert.equal(parsed.status, 502);
    assert.deepEqual(parsed.body, { error: "ai_unavailable" });
    assert.equal(JSON.stringify(parsed.body).includes("undefined"), false);
    assert.deepEqual(await storage.get("chatHistory"), []);
  });

  it("rejects a missing REST chat message and leaves history unchanged", async () => {
    const storage = createStorage({ chatHistory: [] });
    const { agent } = createAgent({ storage });
    const parsed = await readJson(
      await agent.fetch(
        new Request("https://example.test/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        })
      )
    );

    assert.equal(parsed.status, 400);
    assert.deepEqual(parsed.body, { error: "invalid_message" });
    assert.deepEqual(await storage.get("chatHistory"), []);
  });

  it("rejects empty or blank REST chat messages", async () => {
    const storage = createStorage({ chatHistory: [] });
    const { agent } = createAgent({ storage });

    for (const message of ["", " "]) {
      const parsed = await readJson(await agent.fetch(chatRequest(message)));
      assert.equal(parsed.status, 400);
      assert.deepEqual(parsed.body, { error: "invalid_message" });
    }

    assert.deepEqual(await storage.get("chatHistory"), []);
  });

  it("rejects a non-string REST chat message", async () => {
    const storage = createStorage({ chatHistory: [] });
    const { agent } = createAgent({ storage });
    const parsed = await readJson(
      await agent.fetch(
        new Request("https://example.test/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: 12 }),
        })
      )
    );

    assert.equal(parsed.status, 400);
    assert.deepEqual(parsed.body, { error: "invalid_message" });
    assert.deepEqual(await storage.get("chatHistory"), []);
  });

  it("rejects a blank WebSocket chat message and keeps the socket usable", async () => {
    const storage = createStorage({ chatHistory: [] });
    const { agent } = createAgent({ storage });
    const server = await openTestSocket(agent);

    await server.listeners.message({
      data: JSON.stringify({ type: "chat", message: "  " }),
    });
    const afterBlank = await waitForSocketMessage(server, 1);
    assert.deepEqual(afterBlank[0], { type: "error", code: "invalid_message" });
    assert.deepEqual(await storage.get("chatHistory"), []);

    await server.listeners.message({
      data: JSON.stringify({ type: "chat", message: "valid question" }),
    });
    const afterValid = await waitForSocketMessage(server, 2);
    assert.equal(afterValid[1].type, "response");
    assert.equal(afterValid[1].response, "A helpful answer.");

    const history = await storage.get("chatHistory");
    assert.equal(history.length, 2);
    assert.equal(history[0].content, "valid question");
  });

  it("still accepts a normal non-empty string after a rejected message", async () => {
    const storage = createStorage({ chatHistory: [] });
    const { agent } = createAgent({ storage });

    const rejected = await readJson(await agent.fetch(chatRequest("")));
    assert.equal(rejected.status, 400);

    const accepted = await readJson(
      await agent.fetch(chatRequest("What is gravity?"))
    );
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.response, "A helpful answer.");

    const history = await storage.get("chatHistory");
    assert.equal(history.length, 2);
    assert.equal(history[0].content, "What is gravity?");
  });

  it("rejects REST search with a missing, empty, or blank query", async () => {
    for (const history of [
      [],
      [{ role: "user", content: "photosynthesis notes", timestamp: 1 }],
    ]) {
      const storage = createStorage({ chatHistory: history });
      const { agent } = createAgent({ storage });

      for (const path of ["/search", "/search?q=", "/search?q=%20%20"]) {
        const parsed = await readJson(
          await agent.fetch(
            new Request(`https://example.test${path}`, { method: "GET" })
          )
        );
        assert.equal(parsed.status, 400);
        assert.deepEqual(parsed.body, { error: "invalid_query" });
      }
    }
  });

  it("returns matching messages for a normal REST search query", async () => {
    const storage = createStorage({
      chatHistory: [
        { role: "user", content: "Explain photosynthesis", timestamp: 1 },
        { role: "assistant", content: "Plants convert light.", timestamp: 2 },
      ],
    });
    const { agent } = createAgent({ storage });
    const parsed = await readJson(
      await agent.fetch(
        new Request("https://example.test/search?q=photosynthesis", {
          method: "GET",
        })
      )
    );

    assert.equal(parsed.status, 200);
    assert.equal(parsed.body.length, 1);
    assert.equal(parsed.body[0].content, "Explain photosynthesis");
  });

  it("rejects a WebSocket search with a missing or non-string query", async () => {
    const storage = createStorage({
      chatHistory: [
        { role: "user", content: "Explain photosynthesis", timestamp: 1 },
      ],
    });
    const { agent } = createAgent({ storage });
    const server = await openTestSocket(agent);

    await server.listeners.message({
      data: JSON.stringify({ type: "search" }),
    });
    const afterMissing = await waitForSocketMessage(server, 1);
    assert.deepEqual(afterMissing[0], { type: "error", code: "invalid_query" });

    await server.listeners.message({
      data: JSON.stringify({ type: "search", query: 9 }),
    });
    const afterNumber = await waitForSocketMessage(server, 2);
    assert.deepEqual(afterNumber[1], { type: "error", code: "invalid_query" });

    await server.listeners.message({
      data: JSON.stringify({ type: "search", query: "photosynthesis" }),
    });
    const afterValid = await waitForSocketMessage(server, 3);
    assert.equal(afterValid[2].type, "searchResults");
    assert.equal(afterValid[2].results.length, 1);
  });

  it("returns the same newest history for equivalent REST and WebSocket limits", async () => {
    const chatHistory = Array.from({ length: MAX_STORED_MESSAGES }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `message-${i}`,
      timestamp: i,
    }));
    const storage = createStorage({ chatHistory });
    const { agent } = createAgent({ storage });
    const server = await openTestSocket(agent);
    const cases = [
      { query: "", wsLimit: undefined, expected: 20 },
      { query: "?limit=1", wsLimit: 1, expected: 1 },
      { query: "?limit=20", wsLimit: 20, expected: 20 },
      { query: "?limit=50", wsLimit: 50, expected: 50 },
    ];

    for (const { query, wsLimit, expected } of cases) {
      const rest = await readJson(
        await agent.fetch(
          new Request(`https://example.test/history${query}`, { method: "GET" })
        )
      );
      assert.equal(rest.status, 200);
      assert.equal(rest.body.length, expected);

      const before = server.sent.length;
      const payload = { type: "getHistory" };
      if (wsLimit !== undefined) payload.limit = wsLimit;
      await server.listeners.message({ data: JSON.stringify(payload) });
      const sent = await waitForSocketMessage(server, before + 1);
      const reply = sent[before];
      assert.equal(reply.type, "history");
      assert.equal(reply.history.length, expected);
      assert.deepEqual(
        reply.history.map((msg) => msg.content),
        chatHistory.slice(-expected).map((msg) => msg.content)
      );
      assert.deepEqual(
        rest.body.map((msg) => msg.content),
        chatHistory.slice(-expected).map((msg) => msg.content)
      );
    }
  });

  it("rejects invalid history limits on REST and WebSocket without returning history", async () => {
    const chatHistory = Array.from({ length: MAX_STORED_MESSAGES }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `message-${i}`,
      timestamp: i,
    }));
    const storage = createStorage({ chatHistory });
    const { agent } = createAgent({ storage });
    const server = await openTestSocket(agent);
    const invalidValues = [
      0,
      -1,
      1.5,
      "abc",
      "20abc",
      51,
      "",
      "1.5",
      null,
    ];

    for (const value of invalidValues) {
      const rest = await readJson(
        await agent.fetch(
          new Request(
            `https://example.test/history?limit=${encodeURIComponent(String(value))}`,
            { method: "GET" }
          )
        )
      );
      assert.equal(rest.status, 400);
      assert.deepEqual(rest.body, { error: "invalid_limit" });

      const before = server.sent.length;
      await server.listeners.message({
        data: JSON.stringify({ type: "getHistory", limit: value }),
      });
      const sent = await waitForSocketMessage(server, before + 1);
      assert.deepEqual(sent[before], { type: "error", code: "invalid_limit" });
      assert.equal(sent.some((msg) => msg.type === "history"), false);
    }

    const beforeValid = server.sent.length;
    await server.listeners.message({
      data: JSON.stringify({ type: "getHistory", limit: 3 }),
    });
    const afterValid = await waitForSocketMessage(server, beforeValid + 1);
    assert.equal(afterValid[beforeValid].type, "history");
    assert.equal(afterValid[beforeValid].history.length, 3);
  });

  it("returns 500 with a fixed body when storage throws", async () => {
    const storage = {
      async get() {
        throw new Error("sqlite blew up: /tmp/secret.db");
      },
      async put() {},
    };
    const { agent } = createAgent({ storage });
    const parsed = await readJson(await agent.fetch(chatRequest("hello")));

    assert.equal(parsed.status, 500);
    assert.deepEqual(parsed.body, { error: "internal_error" });
    assert.equal(JSON.stringify(parsed.body).includes("secret"), false);
    assert.equal(JSON.stringify(parsed.body).includes("sqlite"), false);
  });
});
