// Service worker: owns task state and talks to Chrome, Notion and the model API.
// The popup sends it messages; all rules live in src/core and are unit tested.
import * as T from "./core/tasks.js";
import { NotionClient, parseDatabaseId } from "./core/notion.js";
import { suggest } from "./core/ai.js";
const boundFetch = ((url, init) => fetch(url, init));
const DEFAULT_SETTINGS = {
    notionToken: "", notionDatabase: "", anthropicKey: "", model: "", notionBase: "", aiBase: "",
};
const COLORS = ["blue", "green", "purple", "orange", "cyan", "pink", "yellow", "red"];
async function loadState() {
    const { state } = await chrome.storage.local.get("state");
    return state ?? T.emptyState();
}
async function saveState(state) {
    await chrome.storage.local.set({ state });
}
async function loadSettings() {
    const { settings } = await chrome.storage.local.get("settings");
    return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}
/** taskId -> tab group id, for this browser session only. */
async function loadGroups() {
    const { groups } = await chrome.storage.session.get("groups");
    return groups ?? {};
}
async function saveGroups(groups) {
    await chrome.storage.session.set({ groups });
}
async function liveGroups() {
    const groups = await loadGroups();
    const existing = new Set((await chrome.tabGroups.query({})).map((g) => g.id));
    const live = {};
    for (const [taskId, gid] of Object.entries(groups))
        if (existing.has(gid))
            live[taskId] = gid;
    return live;
}
function newId() {
    return crypto.randomUUID();
}
async function focusedWindowId() {
    const win = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
    return win.id;
}
async function openTabsInWindow(windowId) {
    const groups = await liveGroups();
    const byGroup = new Map(Object.entries(groups).map(([taskId, gid]) => [gid, taskId]));
    const tabs = await chrome.tabs.query({ windowId });
    return tabs.map((t) => ({ tabId: t.id, url: t.url || t.pendingUrl || "", taskId: byGroup.get(t.groupId) ?? null }));
}
async function tabsOfTask(taskId) {
    const groups = await liveGroups();
    const gid = groups[taskId];
    if (gid === undefined)
        return [];
    return chrome.tabs.query({ groupId: gid });
}
/** Saves what's open in the task's group back into the task before it's closed or synced. */
async function captureIfOpen(state, taskId) {
    const tabs = await tabsOfTask(taskId);
    if (tabs.length === 0)
        return state;
    return T.captureOpenTabs(state, taskId, tabs.map((t) => ({ url: t.url || t.pendingUrl || "", title: t.title })), Date.now());
}
async function openTask(taskId) {
    let state = await loadState();
    const target = T.findTask(state, taskId);
    const windowId = await focusedWindowId();
    if (state.activeTaskId && state.activeTaskId !== taskId) {
        state = await captureIfOpen(state, state.activeTaskId);
    }
    const plan = T.planSwitch(state, taskId, await openTabsInWindow(windowId));
    const groups = await liveGroups();
    const created = [...plan.adoptTabIds];
    for (const url of plan.openUrls) {
        const tab = await chrome.tabs.create({ windowId, url, active: false });
        created.push(tab.id);
    }
    if (created.length) {
        const opts = { tabIds: created };
        if (groups[taskId] !== undefined)
            opts.groupId = groups[taskId];
        else
            opts.createProperties = { windowId };
        const gid = await chrome.tabs.group(opts);
        const color = COLORS[state.tasks.findIndex((t) => t.id === taskId) % COLORS.length];
        await chrome.tabGroups.update(gid, { title: target.name, color, collapsed: false });
        groups[taskId] = gid;
        await saveGroups(groups);
        await chrome.tabs.update(created[0], { active: true });
    }
    else if (groups[taskId] !== undefined) {
        const [first] = await chrome.tabs.query({ groupId: groups[taskId] });
        if (first)
            await chrome.tabs.update(first.id, { active: true });
    }
    if (plan.closeTabIds.length)
        await chrome.tabs.remove(plan.closeTabIds);
    state = T.markOpened(state, taskId, Date.now());
    await saveState(state);
    return state;
}
async function readPage(tabId) {
    try {
        const [res] = await chrome.scripting.executeScript({
            target: { tabId },
            func: () => (document.body ? document.body.innerText : "").slice(0, 20000),
        });
        return typeof res?.result === "string" ? res.result : "";
    }
    catch {
        return "";
    }
}
async function handle(msg) {
    const now = Date.now();
    switch (msg.type) {
        case "getState": {
            const settings = await loadSettings();
            const groups = await liveGroups();
            return {
                state: await loadState(),
                openTaskIds: Object.keys(groups),
                notionReady: Boolean(settings.notionToken && settings.notionDatabase),
                aiReady: Boolean(settings.anthropicKey),
            };
        }
        case "createTask": {
            const state = T.createTask(await loadState(), msg.name, now, newId());
            await saveState(state);
            return { state, taskId: state.tasks[0].id };
        }
        case "addCurrentTab":
        case "addWindowTabs": {
            let tabs;
            if (Array.isArray(msg.tabIds))
                tabs = await Promise.all(msg.tabIds.map((id) => chrome.tabs.get(id)));
            else {
                const windowId = await focusedWindowId();
                tabs = msg.type === "addCurrentTab"
                    ? await chrome.tabs.query({ windowId, active: true })
                    : await chrome.tabs.query({ windowId });
            }
            const res = T.addTabs(await loadState(), msg.taskId, tabs.map((t) => ({ url: t.url || "", title: t.title })), now);
            await saveState(res.state);
            // Pull the added tabs into the task's group if the task is open.
            const groups = await liveGroups();
            const gid = groups[msg.taskId];
            const ids = tabs.filter((t) => t.groupId !== gid && /^https?:/.test(t.url || "")).map((t) => t.id);
            if (gid !== undefined && ids.length)
                await chrome.tabs.group({ tabIds: ids, groupId: gid });
            return { state: res.state, added: res.added, skipped: res.skipped };
        }
        case "removeTab": {
            const state = T.removeTab(await loadState(), msg.taskId, msg.url, now);
            await saveState(state);
            return { state };
        }
        case "renameTask": {
            const state = T.renameTask(await loadState(), msg.taskId, msg.name, now);
            await saveState(state);
            const gid = (await liveGroups())[msg.taskId];
            if (gid !== undefined)
                await chrome.tabGroups.update(gid, { title: T.findTask(state, msg.taskId).name });
            return { state };
        }
        case "setStatus": {
            const state = T.setStatus(await loadState(), msg.taskId, msg.status, now);
            await saveState(state);
            return { state };
        }
        case "setNotes": {
            const state = T.setNotes(await loadState(), msg.taskId, String(msg.notes ?? ""), now);
            await saveState(state);
            return { state };
        }
        case "deleteTask": {
            const state = T.deleteTask(await loadState(), msg.taskId);
            await saveState(state);
            const groups = await loadGroups();
            delete groups[msg.taskId];
            await saveGroups(groups);
            return { state };
        }
        case "openTask":
            return { state: await openTask(msg.taskId) };
        case "checkNotion": {
            const s = await loadSettings();
            const client = new NotionClient({ token: s.notionToken, baseUrl: s.notionBase, fetch: boundFetch });
            return { problems: await client.checkDatabase(parseDatabaseId(s.notionDatabase)) };
        }
        case "syncTask": {
            const s = await loadSettings();
            let state = await captureIfOpen(await loadState(), msg.taskId);
            const client = new NotionClient({ token: s.notionToken, baseUrl: s.notionBase, fetch: boundFetch });
            const pageId = await client.syncTask(T.findTask(state, msg.taskId), parseDatabaseId(s.notionDatabase));
            state = T.markSynced(state, msg.taskId, pageId, Date.now());
            await saveState(state);
            return { state, pageId };
        }
        case "summarize": {
            const s = await loadSettings();
            const state = await loadState();
            const task = T.findTask(state, msg.taskId);
            const tabs = await tabsOfTask(msg.taskId);
            if (tabs.length === 0)
                throw new Error("Open the task first so its pages can be read");
            const pages = [];
            for (const t of tabs) {
                if (!/^https?:/.test(t.url || ""))
                    continue;
                pages.push({ url: t.url, title: t.title || t.url, text: await readPage(t.id) });
            }
            const suggestion = await suggest(task, pages, {
                apiKey: s.anthropicKey, model: s.model, baseUrl: s.aiBase, fetch: boundFetch,
            });
            return { suggestion };
        }
        case "saveSummary": {
            const state = T.setSummary(await loadState(), msg.taskId, msg.summary, msg.nextStep ?? "", now);
            await saveState(state);
            return { state };
        }
        case "getSettings":
            return { settings: await loadSettings() };
        case "saveSettings": {
            const current = await loadSettings();
            const next = { ...current, ...msg.settings };
            await chrome.storage.local.set({ settings: next });
            return { settings: next };
        }
        default:
            throw new Error(`Unknown message ${msg.type}`);
    }
}
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    handle(msg).then((data) => sendResponse({ ok: true, data }), (err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
});
// If the user closes a task's whole group by hand, keep the saved tabs and just forget the group.
chrome.tabGroups.onRemoved.addListener(async (group) => {
    const groups = await loadGroups();
    for (const [taskId, gid] of Object.entries(groups))
        if (gid === group.id)
            delete groups[taskId];
    await saveGroups(groups);
});
