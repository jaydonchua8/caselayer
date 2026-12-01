// URL helpers shared by the task model and the background worker.
const TRACKING_PARAMS = new Set([
    "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
    "gclid", "fbclid", "mc_cid", "mc_eid", "ref_src",
]);
/** True for pages a task can save and reopen later. */
export function isSavable(url) {
    try {
        const u = new URL(url);
        return u.protocol === "http:" || u.protocol === "https:";
    }
    catch {
        return false;
    }
}
/**
 * Canonical form used to decide whether two tabs are the same page:
 * lowercase host, no fragment, no tracking params, no trailing slash.
 */
export function normalizeUrl(url) {
    const u = new URL(url);
    u.hash = "";
    u.hostname = u.hostname.toLowerCase();
    for (const key of [...u.searchParams.keys()]) {
        if (TRACKING_PARAMS.has(key.toLowerCase()))
            u.searchParams.delete(key);
    }
    u.searchParams.sort();
    if (u.pathname.length > 1 && u.pathname.endsWith("/"))
        u.pathname = u.pathname.replace(/\/+$/, "");
    const path = u.pathname === "/" ? "" : u.pathname;
    return `${u.protocol}//${u.host}${path}${u.search}`;
}
