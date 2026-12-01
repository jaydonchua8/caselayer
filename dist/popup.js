// Popup UI. Every change goes through the background worker.
import { sortedTasks } from "./core/tasks.js";
const $ = (id) => document.getElementById(id);
let view = null;
let selected = null;
let pending = null;
async function send(msg) {
    const res = await chrome.runtime.sendMessage(msg);
    if (!res?.ok)
        throw new Error(res?.error || "Something went wrong");
    return res.data;
}
function say(text, isError = false) {
    const el = $("message");
    el.textContent = text;
    el.className = isError ? "error" : "";
}
async function run(label, fn) {
    say(label);
    try {
        await fn();
    }
    catch (e) {
        say(e instanceof Error ? e.message : String(e), true);
    }
}
async function refresh() {
    view = await send({ type: "getState" });
    render();
}
function current() {
    return view?.state.tasks.find((t) => t.id === selected);
}
function when(ts) {
    if (!ts)
        return "never";
    return new Date(ts).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
function renderList() {
    const list = $("tasks");
    list.textContent = "";
    const tasks = view ? sortedTasks(view.state) : [];
    $("empty").hidden = tasks.length > 0;
    for (const task of tasks) {
        const li = document.createElement("li");
        li.dataset.id = task.id;
        if (view.openTaskIds.includes(task.id)) {
            const dot = document.createElement("span");
            dot.className = "open-dot";
            dot.title = "Open in this session";
            li.append(dot);
        }
        const name = document.createElement("span");
        name.className = "name";
        name.textContent = task.name;
        const count = document.createElement("span");
        count.className = "muted";
        count.textContent = `${task.tabs.length} tab${task.tabs.length === 1 ? "" : "s"}`;
        const pill = document.createElement("span");
        pill.className = `pill ${task.status}`;
        pill.textContent = task.status;
        li.append(name, count, pill);
        li.addEventListener("click", () => { selected = task.id; pending = null; render(); });
        list.append(li);
    }
}
function renderDetail(task) {
    const nameInput = $("task-name");
    if (document.activeElement !== nameInput)
        nameInput.value = task.name;
    $("status").value = task.status;
    const notes = $("notes");
    if (document.activeElement !== notes)
        notes.value = task.notes;
    $("tab-count").textContent = `(${task.tabs.length})`;
    const tabs = $("tabs");
    tabs.textContent = "";
    for (const tab of task.tabs) {
        const li = document.createElement("li");
        const a = document.createElement("a");
        a.href = tab.url;
        a.target = "_blank";
        a.textContent = tab.title;
        a.title = tab.url;
        const rm = document.createElement("button");
        rm.textContent = "×";
        rm.title = "Remove from task";
        rm.addEventListener("click", () => run("Removing…", async () => {
            await send({ type: "removeTab", taskId: task.id, url: tab.url });
            await refresh();
            say("Removed");
        }));
        li.append(a, rm);
        tabs.append(li);
    }
    $("summary-box").hidden = !task.summary;
    $("summary").textContent = task.summary ?? "";
    $("suggestion").hidden = !pending;
    if (pending) {
        $("sugg-summary").textContent = pending.summary;
        $("sugg-next").textContent = pending.nextStep || "(none)";
    }
    $("sync-info").textContent = view.notionReady
        ? `Last synced to Notion: ${when(task.syncedAt)}`
        : "Connect Notion in Settings to sync tasks.";
    $("sync").disabled = !view.notionReady;
    $("summarize").disabled = !view.aiReady;
    $("summarize").title = view.aiReady ? "" : "Add an Anthropic API key in Settings";
}
function render() {
    const task = current();
    if (!task)
        selected = null;
    $("list-view").hidden = Boolean(task);
    $("detail-view").hidden = !task;
    if (task)
        renderDetail(task);
    else
        renderList();
}
$("new-task").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $("new-name");
    run("Creating…", async () => {
        const { taskId } = await send({ type: "createTask", name: input.value });
        input.value = "";
        selected = taskId;
        await refresh();
        say("Task created. Add the tabs that belong to it.");
    });
});
$("back").addEventListener("click", () => { selected = null; pending = null; say(""); render(); });
$("task-name").addEventListener("change", () => run("Renaming…", async () => {
    await send({ type: "renameTask", taskId: selected, name: $("task-name").value });
    await refresh();
    say("Renamed");
}));
$("status").addEventListener("change", () => run("Saving…", async () => {
    await send({ type: "setStatus", taskId: selected, status: $("status").value });
    await refresh();
    say("Status saved");
}));
$("notes").addEventListener("change", () => run("Saving…", async () => {
    await send({ type: "setNotes", taskId: selected, notes: $("notes").value });
    await refresh();
    say("Notes saved");
}));
for (const [id, type] of [["add-current", "addCurrentTab"], ["add-window", "addWindowTabs"]]) {
    $(id).addEventListener("click", () => run("Adding…", async () => {
        const r = await send({ type, taskId: selected });
        await refresh();
        say(`Added ${r.added} tab${r.added === 1 ? "" : "s"}${r.skipped ? `, skipped ${r.skipped} (already saved or not a web page)` : ""}`);
    }));
}
$("open-task").addEventListener("click", () => run("Opening…", async () => {
    await send({ type: "openTask", taskId: selected });
    await refresh();
    say("Task opened. Tabs from the previous task were saved and closed.");
}));
$("sync").addEventListener("click", () => run("Syncing to Notion…", async () => {
    await send({ type: "syncTask", taskId: selected });
    await refresh();
    say("Synced to Notion");
}));
$("summarize").addEventListener("click", () => run("Reading pages…", async () => {
    // Reading page text needs access to those sites; Chrome asks once.
    const granted = await chrome.permissions.request({ origins: ["<all_urls>"] });
    if (!granted)
        throw new Error("Case Layer needs permission to read the task's pages to summarize them");
    say("Summarizing…");
    const { suggestion } = await send({ type: "summarize", taskId: selected });
    pending = suggestion;
    render();
    say("Review the summary, then save or discard it.");
}));
$("sugg-save").addEventListener("click", () => run("Saving…", async () => {
    if (!pending)
        return;
    await send({ type: "saveSummary", taskId: selected, ...pending });
    pending = null;
    await refresh();
    say("Summary saved to the task");
}));
$("sugg-discard").addEventListener("click", () => { pending = null; render(); say("Discarded"); });
$("delete").addEventListener("click", () => {
    const task = current();
    if (!task)
        return;
    const btn = $("delete");
    if (btn.dataset.confirm !== task.id) {
        btn.dataset.confirm = task.id;
        btn.textContent = "Click again to delete";
        return;
    }
    run("Deleting…", async () => {
        await send({ type: "deleteTask", taskId: task.id });
        btn.dataset.confirm = "";
        btn.textContent = "Delete";
        selected = null;
        await refresh();
        say("Task deleted. Its tabs were left open.");
    });
});
refresh().catch((e) => say(e.message, true));
