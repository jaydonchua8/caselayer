import { test } from "node:test";
import assert from "node:assert/strict";
import { NotionClient, NotionError, buildChildren, buildProperties, richText, parseDatabaseId, chunk } from "../dist/core/notion.js";

const DB = "0123456789abcdef0123456789abcdef";

function task(over = {}) {
  return {
    id: "t1", name: "Notion application", status: "waiting", notes: "Referral from Sam", createdAt: 1, updatedAt: 1_700_000_000_000,
    tabs: [{ url: "https://notion.so/careers", title: "Careers", addedAt: 1 }], ...over,
  };
}

/** Records calls and answers from a queue of responses. */
function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    const r = responses.shift() ?? { status: 200, body: {} };
    return { status: r.status, headers: { get: (k) => (r.headers || {})[k] ?? null }, json: async () => r.body };
  };
  return { fn, calls };
}

test("richText splits long text at Notion's 2000 character limit", () => {
  const parts = richText("x".repeat(4500));
  assert.deepEqual(parts.map((p) => p.text.content.length), [2000, 2000, 500]);
});

test("buildProperties maps status labels and counts tabs", () => {
  const p = buildProperties(task());
  assert.equal(p.Status.select.name, "Waiting");
  assert.equal(p.Tabs.number, 1);
  assert.equal(p.Name.title[0].text.content, "Notion application");
  assert.equal(p["Last active"].date.start, new Date(1_700_000_000_000).toISOString());
});

test("buildChildren writes links as bookmarks, then summary and notes", () => {
  const blocks = buildChildren(task({ summary: "Applied." }));
  assert.deepEqual(blocks.map((b) => b.type), ["heading_2", "bookmark", "heading_2", "paragraph", "heading_2", "paragraph"]);
  assert.equal(blocks[1].bookmark.url, "https://notion.so/careers");
});

test("parseDatabaseId accepts raw ids, dashed ids and database links", () => {
  assert.equal(parseDatabaseId(DB), DB);
  assert.equal(parseDatabaseId("01234567-89ab-cdef-0123-456789abcdef"), DB);
  assert.equal(parseDatabaseId(`https://www.notion.so/team/Tasks-${DB}?v=abc`), DB);
  assert.throws(() => parseDatabaseId("hello"), NotionError);
});

test("first sync creates a page with headers, properties and body", async () => {
  const f = fakeFetch([{ status: 200, body: { id: "page-1" } }]);
  const c = new NotionClient({ token: " secret_x ", fetch: f.fn });
  const id = await c.syncTask(task(), DB);
  assert.equal(id, "page-1");
  const call = f.calls[0];
  assert.equal(call.method, "POST");
  assert.equal(call.url, "https://api.notion.com/v1/pages");
  assert.equal(call.headers.Authorization, "Bearer secret_x");
  assert.equal(call.headers["Notion-Version"], "2022-06-28");
  assert.equal(call.body.parent.database_id, DB);
  assert.ok(call.body.children.length > 0);
});

test("a task with more than 100 blocks is appended in chunks", async () => {
  const tabs = Array.from({ length: 150 }, (_, i) => ({ url: `https://x.com/${i}`, title: `T${i}`, addedAt: 1 }));
  const f = fakeFetch([{ status: 200, body: { id: "page-1" } }]);
  await new NotionClient({ token: "s", fetch: f.fn }).syncTask(task({ tabs }), DB);
  assert.equal(f.calls[0].body.children.length, 100);
  assert.equal(f.calls[1].method, "PATCH");
  assert.equal(f.calls[1].url, "https://api.notion.com/v1/blocks/page-1/children");
  assert.equal(f.calls[0].body.children.length + f.calls.slice(1).reduce((n, c) => n + c.body.children.length, 0), 1 + 150 + 2);
  assert.deepEqual(chunk([1, 2, 3], 2), [[1, 2], [3]]);
});

test("re-sync updates properties and replaces the body, following pagination", async () => {
  const f = fakeFetch([
    { status: 200, body: { id: "page-1", archived: false } },
    { status: 200, body: { results: [{ id: "b1" }, { id: "b2" }], has_more: true, next_cursor: "c2" } },
    { status: 200, body: { results: [{ id: "b3" }], has_more: false } },
  ]);
  const id = await new NotionClient({ token: "s", fetch: f.fn }).syncTask(task({ notionPageId: "page-1" }), DB);
  assert.equal(id, "page-1");
  const sig = f.calls.map((c) => `${c.method} ${c.url.replace("https://api.notion.com", "")}`);
  assert.deepEqual(sig, [
    "PATCH /v1/pages/page-1",
    "GET /v1/blocks/page-1/children?page_size=100",
    "GET /v1/blocks/page-1/children?page_size=100&start_cursor=c2",
    "DELETE /v1/blocks/b1",
    "DELETE /v1/blocks/b2",
    "DELETE /v1/blocks/b3",
    "PATCH /v1/blocks/page-1/children",
  ]);
});

test("if the synced page was deleted in Notion, a new page is created", async () => {
  const f = fakeFetch([
    { status: 404, body: { code: "object_not_found", message: "Could not find page" } },
    { status: 200, body: { id: "page-2" } },
  ]);
  const id = await new NotionClient({ token: "s", fetch: f.fn }).syncTask(task({ notionPageId: "gone" }), DB);
  assert.equal(id, "page-2");
  assert.equal(f.calls[1].method, "POST");
});

test("429 responses are retried after Retry-After, other errors surface Notion's message", async () => {
  const waits = [];
  const f = fakeFetch([
    { status: 429, headers: { "Retry-After": "2" }, body: {} },
    { status: 200, body: { id: "page-1" } },
  ]);
  const c = new NotionClient({ token: "s", fetch: f.fn, sleep: async (ms) => { waits.push(ms); } });
  assert.equal(await c.syncTask(task(), DB), "page-1");
  assert.deepEqual(waits, [2000]);

  const bad = fakeFetch([{ status: 401, body: { code: "unauthorized", message: "API token is invalid." } }]);
  await assert.rejects(new NotionClient({ token: "s", fetch: bad.fn }).syncTask(task(), DB), /API token is invalid/);
});

test("checkDatabase reports missing properties and wrong types", async () => {
  const f = fakeFetch([{ status: 200, body: { properties: { Name: { type: "title" }, Status: { type: "status" }, Tabs: { type: "number" } } } }]);
  const problems = await new NotionClient({ token: "s", fetch: f.fn }).checkDatabase(DB);
  assert.deepEqual(problems, ['"Status" should be select, found status', 'Missing property "Last active" (date)']);
});

test("a client without a token refuses to start", () => {
  assert.throws(() => new NotionClient({ token: "  ", fetch: async () => ({}) }), /integration token/);
});
