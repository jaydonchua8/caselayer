import { test } from "node:test";
import assert from "node:assert/strict";
import * as T from "../dist/core/tasks.js";
import { normalizeUrl, isSavable } from "../dist/core/url.js";

const NOW = 1_700_000_000_000;

function withTask(name = "Notion application") {
  return T.createTask(T.emptyState(), name, NOW, "t1");
}

test("normalizeUrl drops fragments, tracking params and trailing slashes", () => {
  assert.equal(normalizeUrl("https://Example.com/jobs/?utm_source=x&b=2&a=1#top"), "https://example.com/jobs?a=1&b=2");
  assert.equal(normalizeUrl("https://example.com/"), "https://example.com");
  assert.equal(normalizeUrl("https://example.com/a/"), normalizeUrl("https://example.com/a"));
});

test("isSavable accepts only http and https pages", () => {
  assert.ok(isSavable("https://notion.so"));
  assert.ok(!isSavable("chrome://extensions"));
  assert.ok(!isSavable("about:blank"));
  assert.ok(!isSavable("not a url"));
});

test("createTask trims the name and rejects empty, long and duplicate names", () => {
  const s = withTask("  Notion   application ");
  assert.equal(s.tasks[0].name, "Notion application");
  assert.throws(() => T.createTask(s, "   ", NOW, "t2"), /empty/);
  assert.throws(() => T.createTask(s, "x".repeat(81), NOW, "t2"), /80/);
  assert.throws(() => T.createTask(s, "notion APPLICATION", NOW, "t2"), /already exists/);
});

test("addTabs skips non-web pages and pages already in the task", () => {
  let s = withTask();
  const r1 = T.addTabs(s, "t1", [
    { url: "https://notion.so/careers", title: "Careers" },
    { url: "chrome://newtab/" },
    { url: "https://notion.so/careers#intern", title: "Same page" },
  ], NOW);
  assert.equal(r1.added, 1);
  assert.equal(r1.skipped, 2);
  const r2 = T.addTabs(r1.state, "t1", [{ url: "https://notion.so/careers/?utm_source=li" }], NOW);
  assert.equal(r2.added, 0);
  assert.equal(r2.state, r1.state, "no-op returns the same state object");
});

test("removeTab matches by normalized URL", () => {
  let s = T.addTabs(withTask(), "t1", [{ url: "https://a.com/x" }, { url: "https://b.com" }], NOW).state;
  s = T.removeTab(s, "t1", "https://a.com/x/#frag", NOW + 1);
  assert.deepEqual(s.tasks[0].tabs.map((t) => t.url), ["https://b.com"]);
});

test("captureOpenTabs keeps navigation inside the task and preserves titles and add times", () => {
  let s = T.addTabs(withTask(), "t1", [{ url: "https://a.com", title: "A" }, { url: "https://b.com", title: "B" }], NOW).state;
  s = T.captureOpenTabs(s, "t1", [
    { url: "https://a.com/" },
    { url: "https://c.com/next", title: "C" },
    { url: "chrome://settings" },
  ], NOW + 5);
  const tabs = s.tasks[0].tabs;
  assert.deepEqual(tabs.map((t) => t.url), ["https://a.com/", "https://c.com/next"]);
  assert.equal(tabs[0].title, "A");
  assert.equal(tabs[0].addedAt, NOW);
  assert.equal(tabs[1].addedAt, NOW + 5);
});

test("planSwitch closes the open task's tabs, opens only missing pages, never touches untasked tabs", () => {
  let s = T.createTask(T.emptyState(), "A", NOW, "a");
  s = T.createTask(s, "B", NOW, "b");
  s = T.addTabs(s, "b", [{ url: "https://b1.com" }, { url: "https://b2.com" }], NOW).state;
  s = T.markOpened(s, "a", NOW);
  const plan = T.planSwitch(s, "b", [
    { tabId: 1, url: "https://a1.com", taskId: "a" },
    { tabId: 2, url: "https://mail.google.com", taskId: null },
    { tabId: 3, url: "https://b2.com/", taskId: "b" },
  ]);
  assert.deepEqual(plan.closeTabIds, [1]);
  assert.deepEqual(plan.adoptTabIds, []);
  assert.deepEqual(plan.openUrls, ["https://b1.com"]);
});

test("planSwitch reuses an untasked tab that already shows one of the task's pages", () => {
  let s = T.addTabs(withTask(), "t1", [{ url: "https://x.com/a" }, { url: "https://x.com/b" }], NOW).state;
  const plan = T.planSwitch(s, "t1", [
    { tabId: 4, url: "https://x.com/a#section", taskId: null },
    { tabId: 5, url: "https://x.com/a", taskId: null },
    { tabId: 6, url: "https://other.com", taskId: null },
  ]);
  assert.deepEqual(plan, { closeTabIds: [], adoptTabIds: [4], openUrls: ["https://x.com/b"] });
});

test("planSwitch to the task that is already open closes nothing", () => {
  let s = T.addTabs(withTask(), "t1", [{ url: "https://x.com" }], NOW).state;
  s = T.markOpened(s, "t1", NOW);
  const plan = T.planSwitch(s, "t1", [{ tabId: 9, url: "https://x.com", taskId: "t1" }]);
  assert.deepEqual(plan, { closeTabIds: [], adoptTabIds: [], openUrls: [] });
});

test("setSummary stores the summary and adds the next step to notes once", () => {
  let s = T.setNotes(withTask(), "t1", "Referral from Sam", NOW);
  s = T.setSummary(s, "t1", " Applied on Nov 30. ", "Email the recruiter", NOW);
  s = T.setSummary(s, "t1", "Applied on Nov 30.", "Email the recruiter", NOW);
  assert.equal(s.tasks[0].summary, "Applied on Nov 30.");
  assert.equal(s.tasks[0].notes, "Referral from Sam\nNext step: Email the recruiter");
});

test("deleteTask clears the open task and unknown ids throw", () => {
  let s = T.markOpened(withTask(), "t1", NOW);
  s = T.deleteTask(s, "t1");
  assert.equal(s.activeTaskId, null);
  assert.equal(s.tasks.length, 0);
  assert.throws(() => T.deleteTask(s, "nope"), /No task/);
  assert.throws(() => T.setStatus(withTask(), "t1", "archived", NOW), /Unknown status/);
});

test("sortedTasks puts the open task first, then by status and recent activity", () => {
  let s = T.createTask(T.emptyState(), "Done one", NOW, "d");
  s = T.setStatus(s, "d", "done", NOW + 10);
  s = T.createTask(s, "Old active", NOW, "o");
  s = T.createTask(s, "New active", NOW + 5, "n");
  s = T.createTask(s, "Waiting", NOW, "w");
  s = T.setStatus(s, "w", "waiting", NOW);
  s = T.markOpened(s, "w", NOW);
  assert.deepEqual(T.sortedTasks(s).map((t) => t.id), ["w", "n", "o", "d"]);
});
