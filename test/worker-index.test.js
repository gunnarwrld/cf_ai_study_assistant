import { describe, it } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/index.js";
import { StudyAgent } from "../worker/study-agent.js";

function createStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    async get(key) {
      return data.has(key) ? structuredClone(data.get(key)) : undefined;
    },
    async put(key, value) {
      data.set(key, structuredClone(value));
    },
  };
}

function createNamespace() {
  const agents = new Map();
  return {
    idFromName(name) {
      return name;
    },
    get(id) {
      if (!agents.has(id)) {
        const agent = new StudyAgent(
          { storage: createStorage() },
          {
            AI: {
              run: async (_model, payload) => ({
                response: `echo:${payload.messages.at(-1).content}`,
              }),
            },
          }
        );
        agents.set(id, agent);
      }
      const agent = agents.get(id);
      return {
        fetch(request) {
          return agent.fetch(request);
        },
      };
    },
  };
}

async function readJson(response) {
  return {
    status: response.status,
    body: await response.json(),
    sessionId: response.headers.get("X-Session-ID"),
  };
}

describe("worker session routing", () => {
  it("keeps two sessions from seeing each other's history", async () => {
    const env = { STUDY_AGENT: createNamespace() };

    const chatA = await worker.fetch(
      new Request("https://example.test/api/chat?sessionId=session-a", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "alpha only" }),
      }),
      env
    );
    const chatB = await worker.fetch(
      new Request("https://example.test/api/chat?sessionId=session-b", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "beta only" }),
      }),
      env
    );

    assert.equal(chatA.status, 200);
    assert.equal(chatB.status, 200);

    const historyA = await readJson(
      await worker.fetch(
        new Request("https://example.test/api/history?sessionId=session-a"),
        env
      )
    );
    const historyB = await readJson(
      await worker.fetch(
        new Request("https://example.test/api/history?sessionId=session-b"),
        env
      )
    );

    assert.equal(historyA.status, 200);
    assert.equal(historyB.status, 200);
    assert.deepEqual(
      historyA.body.map((msg) => msg.content),
      ["alpha only", "echo:alpha only"]
    );
    assert.deepEqual(
      historyB.body.map((msg) => msg.content),
      ["beta only", "echo:beta only"]
    );
    assert.equal(
      historyA.body.some((msg) => String(msg.content).includes("beta")),
      false
    );
    assert.equal(
      historyB.body.some((msg) => String(msg.content).includes("alpha")),
      false
    );
  });
});
