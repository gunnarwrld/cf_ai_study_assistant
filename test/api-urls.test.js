import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { apiUrls } from "../frontend/api-urls.js";

describe("apiUrls", () => {
  it("uses the page origin on 127.0.0.1", () => {
    const urls = apiUrls({
      origin: "http://127.0.0.1:8787",
      protocol: "http:",
    });
    assert.equal(urls.httpBase, "http://127.0.0.1:8787");
    assert.equal(urls.wsOrigin, "ws://127.0.0.1:8787");
  });

  it("keeps a non-default local port", () => {
    const urls = apiUrls({
      origin: "http://localhost:8788",
      protocol: "http:",
    });
    assert.equal(urls.httpBase, "http://localhost:8788");
    assert.equal(urls.wsOrigin, "ws://localhost:8788");
  });

  it("uses wss on https origins, including workers.dev hosts", () => {
    const urls = apiUrls({
      origin: "https://preview.example.workers.dev",
      protocol: "https:",
    });
    assert.equal(urls.httpBase, "https://preview.example.workers.dev");
    assert.equal(urls.wsOrigin, "wss://preview.example.workers.dev");
  });
});
