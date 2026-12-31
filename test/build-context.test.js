import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildContext,
  DEFAULT_MAX_CONTEXT_CHARS,
  LEGACY_ERROR_REPLY,
  MAX_CONTEXT_MESSAGES,
  SYSTEM_PROMPT,
} from "../worker/study-agent.js";

function promptChars(messages) {
  return messages.reduce((sum, msg) => sum + msg.content.length, 0);
}

describe("buildContext", () => {
  it("always starts with the system prompt and ends with the newest user message", () => {
    const context = buildContext(
      [{ role: "assistant", content: "Earlier answer" }],
      "What is mitosis?"
    );

    assert.equal(context[0].role, "system");
    assert.equal(context[0].content, SYSTEM_PROMPT);
    assert.equal(context.at(-1).role, "user");
    assert.equal(context.at(-1).content, "What is mitosis?");
  });

  it("keeps the newest user message even when it alone exceeds the budget", () => {
    const huge = "Q".repeat(DEFAULT_MAX_CONTEXT_CHARS + 50);
    const context = buildContext(
      [{ role: "user", content: "older" }],
      huge,
      DEFAULT_MAX_CONTEXT_CHARS
    );

    assert.equal(context.at(-1).content, huge);
    assert.equal(context.length, 2);
  });

  it("drops older whole messages once the character budget is reached", () => {
    const history = [
      { role: "user", content: "A".repeat(40) },
      { role: "assistant", content: "B".repeat(40) },
      { role: "user", content: "C".repeat(40) },
      { role: "assistant", content: "D".repeat(40) },
    ];
    const newest = "E".repeat(20);
    const budget = SYSTEM_PROMPT.length + newest.length + 40 + 40;

    const context = buildContext(history, newest, budget);

    assert.deepEqual(
      context.map((msg) => msg.content),
      [SYSTEM_PROMPT, "C".repeat(40), "D".repeat(40), newest]
    );
    assert.ok(promptChars(context) <= budget);
    assert.equal(
      context.some((msg) => msg.content === "A".repeat(40)),
      false
    );
    assert.equal(
      context.some((msg) => msg.content === "B".repeat(40)),
      false
    );
  });

  it("never cuts a message in half to fit the budget", () => {
    const history = [{ role: "assistant", content: "X".repeat(80) }];
    const newest = "short question";
    const budget = SYSTEM_PROMPT.length + newest.length + 20;

    const context = buildContext(history, newest, budget);

    assert.deepEqual(
      context.map((msg) => msg.content),
      [SYSTEM_PROMPT, newest]
    );
  });

  it("keeps at most 10 conversation messages including the newest user message", () => {
    const history = Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `msg-${i}`,
    }));

    const context = buildContext(history, "newest", 100000);
    const conversation = context.slice(1);

    assert.equal(conversation.length, MAX_CONTEXT_MESSAGES);
    assert.equal(conversation.at(-1).content, "newest");
    assert.equal(conversation[0].content, "msg-11");
  });

  it("skips stored assistant messages that match the legacy fallback text", () => {
    const history = [
      { role: "user", content: "Explain gravity" },
      { role: "assistant", content: LEGACY_ERROR_REPLY },
      { role: "user", content: "Try again" },
    ];

    const context = buildContext(history, "Please continue");
    const contents = context.map((msg) => msg.content);

    assert.ok(!contents.includes(LEGACY_ERROR_REPLY));
    assert.ok(contents.includes("Explain gravity"));
    assert.ok(contents.includes("Try again"));
    assert.equal(contents.at(-1), "Please continue");
  });

  it("keeps a long 10-message history under MAX_CONTEXT_CHARS", () => {
    const history = Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `${i}-`.padEnd(2000, "x"),
    }));
    const newest = "final question";
    const context = buildContext(history, newest, DEFAULT_MAX_CONTEXT_CHARS);

    assert.ok(promptChars(context) <= DEFAULT_MAX_CONTEXT_CHARS);
    assert.equal(context.at(-1).content, newest);
    assert.ok(context.length - 1 < 11);
  });
});
