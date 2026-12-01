import { test } from "node:test";
import assert from "node:assert/strict";
import { budgetPages, buildRequest, parseSuggestion, suggest, AiError, DEFAULT_MODEL } from "../dist/core/ai.js";

const task = { id: "t1", name: "Notion application", status: "active", notes: "Referral from Sam", tabs: [], createdAt: 1, updatedAt: 1 };

test("budgetPages caps each page and the total, and drops empty pages", () => {
  const pages = [
    { url: "a", title: "A", text: "x".repeat(10) },
    { url: "b", title: "B", text: "   \n " },
    { url: "c", title: "C", text: "y".repeat(50) },
    { url: "d", title: "D", text: "z".repeat(50) },
  ];
  const kept = budgetPages(pages, 30, 60);
  assert.deepEqual(kept.map((p) => [p.url, p.text.length]), [["a", 10], ["c", 30], ["d", 20]]);
});

test("buildRequest includes the task, notes and pages and uses the default model when blank", () => {
  const req = buildRequest(task, [{ url: "https://notion.so/careers", title: "Careers", text: "Intern role" }], "  ");
  assert.equal(req.model, DEFAULT_MODEL);
  const content = req.messages[0].content;
  assert.match(content, /Task: Notion application/);
  assert.match(content, /Referral from Sam/);
  assert.match(content, /Page 1: Careers \(https:\/\/notion.so\/careers\)/);
  assert.throws(() => buildRequest(task, [{ url: "u", title: "t", text: " " }], "m"), /readable text/);
});

test("parseSuggestion reads JSON even with text around it and validates fields", () => {
  assert.deepEqual(parseSuggestion('Sure:\n{"summary": " Applied. ", "nextStep": "Email Sam"}\n'), { summary: "Applied.", nextStep: "Email Sam" });
  assert.throws(() => parseSuggestion("no json here"), AiError);
  assert.throws(() => parseSuggestion('{"nextStep": "x"}'), /no summary/);
  assert.throws(() => parseSuggestion("{not json}"), /valid JSON/);
});

test("suggest sends the Anthropic headers and returns the parsed suggestion", async () => {
  let seen;
  const fetch = async (url, init) => {
    seen = { url, init };
    return { status: 200, headers: { get: () => null }, json: async () => ({ content: [{ type: "text", text: '{"summary":"S","nextStep":"N"}' }] }) };
  };
  const out = await suggest(task, [{ url: "u", title: "t", text: "hello" }], { apiKey: "k", baseUrl: "http://127.0.0.1:9/", fetch });
  assert.deepEqual(out, { summary: "S", nextStep: "N" });
  assert.equal(seen.url, "http://127.0.0.1:9/v1/messages");
  assert.equal(seen.init.headers["x-api-key"], "k");
  assert.equal(seen.init.headers["anthropic-version"], "2023-06-01");
});

test("suggest needs an API key and surfaces API errors", async () => {
  await assert.rejects(suggest(task, [], { apiKey: "", fetch: async () => ({}) }), /API key/);
  const fetch = async () => ({ status: 401, headers: { get: () => null }, json: async () => ({ error: { message: "invalid x-api-key" } }) });
  await assert.rejects(suggest(task, [{ url: "u", title: "t", text: "hi" }], { apiKey: "k", fetch }), /invalid x-api-key/);
});
