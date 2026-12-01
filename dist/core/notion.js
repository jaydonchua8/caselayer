// Notion sync: one database page per task. fetch is injected so the client
// runs the same way in the extension and in tests against a mock server.
export const NOTION_VERSION = "2022-06-28";
export const DEFAULT_NOTION_BASE = "https://api.notion.com";
const MAX_TEXT = 2000; // Notion's limit per rich_text item
const MAX_CHILDREN = 100; // Notion's limit per append request
/** The database properties Case Layer writes, with the type each must have. */
export const REQUIRED_PROPERTIES = {
    Name: "title",
    Status: "select",
    Tabs: "number",
    "Last active": "date",
};
export class NotionError extends Error {
    status;
    code;
    constructor(message, status, code) {
        super(message);
        this.status = status;
        this.code = code;
    }
}
/** Splits text into rich_text items that each fit Notion's 2000 character limit. */
export function richText(text) {
    const out = [];
    for (let i = 0; i < text.length; i += MAX_TEXT) {
        out.push({ type: "text", text: { content: text.slice(i, i + MAX_TEXT) } });
    }
    return out;
}
const STATUS_LABEL = { active: "Active", waiting: "Waiting", done: "Done" };
export function buildProperties(task) {
    const last = new Date(Math.max(task.updatedAt, task.lastOpenedAt ?? 0)).toISOString();
    return {
        Name: { title: richText(task.name.slice(0, MAX_TEXT)) },
        Status: { select: { name: STATUS_LABEL[task.status] } },
        Tabs: { number: task.tabs.length },
        "Last active": { date: { start: last } },
    };
}
function heading(text) {
    return { object: "block", type: "heading_2", heading_2: { rich_text: richText(text) } };
}
function paragraphs(text) {
    return text
        .split(/\n{2,}|\n/)
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => ({ object: "block", type: "paragraph", paragraph: { rich_text: richText(p) } }));
}
/** Page body: the task's links as bookmarks, then the summary and notes. */
export function buildChildren(task) {
    const blocks = [heading("Links")];
    if (task.tabs.length === 0)
        blocks.push(...paragraphs("No saved tabs yet."));
    for (const tab of task.tabs) {
        blocks.push({
            object: "block",
            type: "bookmark",
            bookmark: { url: tab.url, caption: richText(tab.title.slice(0, MAX_TEXT)) },
        });
    }
    if (task.summary)
        blocks.push(heading("Summary"), ...paragraphs(task.summary));
    if (task.notes.trim())
        blocks.push(heading("Notes"), ...paragraphs(task.notes));
    return blocks;
}
export function chunk(items, size = MAX_CHILDREN) {
    const out = [];
    for (let i = 0; i < items.length; i += size)
        out.push(items.slice(i, i + size));
    return out;
}
/** Accepts a raw database id or a Notion database URL and returns the 32-hex id. */
export function parseDatabaseId(input) {
    const compact = input.trim().replace(/-/g, "");
    const m = compact.match(/([0-9a-f]{32})(?:\?|$|[^0-9a-f])/i) || compact.match(/^([0-9a-f]{32})$/i);
    if (!m)
        throw new NotionError("That doesn't look like a Notion database ID or link", 0);
    return m[1].toLowerCase();
}
export class NotionClient {
    opts;
    base;
    sleep;
    maxRetries;
    constructor(opts) {
        this.opts = opts;
        if (!opts.token.trim())
            throw new NotionError("Add a Notion integration token in Settings first", 0);
        this.base = (opts.baseUrl || DEFAULT_NOTION_BASE).replace(/\/$/, "");
        this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
        this.maxRetries = opts.maxRetries ?? 3;
    }
    async request(method, path, body) {
        for (let attempt = 0;; attempt++) {
            const res = await this.opts.fetch(this.base + path, {
                method,
                headers: {
                    Authorization: `Bearer ${this.opts.token.trim()}`,
                    "Notion-Version": NOTION_VERSION,
                    "Content-Type": "application/json",
                },
                body: body === undefined ? undefined : JSON.stringify(body),
            });
            if (res.status === 429 && attempt < this.maxRetries) {
                const wait = Number(res.headers.get("Retry-After")) || 1;
                await this.sleep(wait * 1000);
                continue;
            }
            const data = await res.json().catch(() => ({}));
            if (res.status >= 200 && res.status < 300)
                return data;
            throw new NotionError(data?.message || `Notion returned HTTP ${res.status}`, res.status, data?.code);
        }
    }
    /** Lists properties the database is missing or has with the wrong type. Empty means ready. */
    async checkDatabase(databaseId) {
        const db = await this.request("GET", `/v1/databases/${databaseId}`);
        const props = db.properties || {};
        const problems = [];
        for (const [name, type] of Object.entries(REQUIRED_PROPERTIES)) {
            if (!props[name])
                problems.push(`Missing property "${name}" (${type})`);
            else if (props[name].type !== type)
                problems.push(`"${name}" should be ${type}, found ${props[name].type}`);
        }
        return problems;
    }
    async listChildren(blockId) {
        const ids = [];
        let cursor;
        do {
            const q = cursor ? `?page_size=100&start_cursor=${encodeURIComponent(cursor)}` : "?page_size=100";
            const page = await this.request("GET", `/v1/blocks/${blockId}/children${q}`);
            for (const b of page.results || [])
                ids.push(b.id);
            cursor = page.has_more ? page.next_cursor : undefined;
        } while (cursor);
        return ids;
    }
    async append(blockId, blocks) {
        for (const part of chunk(blocks)) {
            await this.request("PATCH", `/v1/blocks/${blockId}/children`, { children: part });
        }
    }
    /**
     * Creates the task's page, or updates it if it was synced before. Returns the page id.
     * If the old page was deleted in Notion, a new one is created.
     */
    async syncTask(task, databaseId) {
        const properties = buildProperties(task);
        const children = buildChildren(task);
        if (task.notionPageId) {
            try {
                const page = await this.request("PATCH", `/v1/pages/${task.notionPageId}`, { properties });
                if (!page.archived) {
                    for (const id of await this.listChildren(task.notionPageId)) {
                        await this.request("DELETE", `/v1/blocks/${id}`);
                    }
                    await this.append(task.notionPageId, children);
                    return task.notionPageId;
                }
            }
            catch (e) {
                if (!(e instanceof NotionError && e.status === 404))
                    throw e;
            }
        }
        const [first = [], ...rest] = chunk(children);
        const page = await this.request("POST", "/v1/pages", {
            parent: { database_id: databaseId },
            properties,
            children: first,
        });
        for (const part of rest)
            await this.request("PATCH", `/v1/blocks/${page.id}/children`, { children: part });
        return page.id;
    }
}
