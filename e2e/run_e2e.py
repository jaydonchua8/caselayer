"""End-to-end test: loads the built extension into real Chrome (headless) and drives it.

Runs against local stand-ins for web pages, the Notion API and the Anthropic API
(see mock_server.py), so it needs no keys and no network. Usage:

    npm run build && python3 e2e/run_e2e.py

Set CHROME to the Chrome binary if it isn't /usr/bin/google-chrome.
"""
import json
import os
import shutil
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

sys.path.insert(0, str(Path(__file__).parent))
import mock_server  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
CHROME = os.environ.get("CHROME", "/usr/bin/google-chrome")
SHOTS = ROOT / "docs"

checks = []


def check(name, cond, detail=""):
    checks.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name + (f"  [{detail}]" if detail and not cond else ""))


def build_test_extension():
    """Copies the built extension and grants the local mock host up front (no permission prompt in headless)."""
    out = Path(tempfile.mkdtemp(prefix="caselayer-ext-"))
    for name in ("popup.html", "popup.css", "options.html"):
        shutil.copy(ROOT / name, out / name)
    shutil.copytree(ROOT / "dist", out / "dist")
    manifest = json.loads((ROOT / "manifest.json").read_text())
    manifest["host_permissions"] += ["http://127.0.0.1/*", "<all_urls>"]
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2))
    return out


def wait_msg(pg, equals=None, contains=None, starts=None, cls=None, timeout=10):
    """Polls the #message line from Python (extension pages forbid eval, so wait_for_function can't be used)."""
    end = time.time() + timeout
    text = klass = ""
    while time.time() < end:
        text = pg.locator("#message").text_content() or ""
        klass = pg.locator("#message").get_attribute("class") or ""
        if ((equals is None or text == equals) and (contains is None or contains in text)
                and (starts is None or text.startswith(starts)) and (cls is None or klass == cls)):
            return text
        time.sleep(0.1)
    raise TimeoutError(f"message stayed {text!r} (class {klass!r})")


def mock_log(base):
    with urllib.request.urlopen(base + "/__log") as r:
        return json.loads(r.read())


def main():
    server = mock_server.start()
    base = f"http://127.0.0.1:{server.server_address[1]}"
    ext = build_test_extension()
    profile = tempfile.mkdtemp(prefix="caselayer-profile-")
    SHOTS.mkdir(exist_ok=True)

    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            profile, executable_path=CHROME, headless=False,
            args=["--headless=new", f"--disable-extensions-except={ext}", f"--load-extension={ext}", "--no-first-run"],
        )
        sw = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker", timeout=15000)
        ext_id = sw.url.split("/")[2]
        check("extension loads and its service worker starts", ext_id)

        # Settings: point the extension at the local mock APIs.
        opt = ctx.pages[0] if ctx.pages else ctx.new_page()
        opt.goto(f"chrome-extension://{ext_id}/options.html")
        opt.fill("#notionToken", "secret_test")
        opt.fill("#notionDatabase", f"https://www.notion.so/me/Tasks-{mock_server.DB_ID}?v=1")
        opt.fill("#anthropicKey", "sk-test")
        opt.evaluate("document.querySelector('details').open = true")
        opt.fill("#notionBase", base)
        opt.fill("#aiBase", base)
        opt.click("#save")
        wait_msg(opt, equals='Saved')
        opt.click("#check")
        wait_msg(opt, contains='ready', timeout=10)
        check("settings save and the Notion database check passes", "ready" in opt.inner_text("#message"))

        # Some ordinary tabs: two for the application, one for a quiz, one untasked.
        web = {}
        for key in ("careers", "referral", "quiz", "mail"):
            pg = ctx.new_page()
            pg.goto(f"{base}/page/{key}")
            web[key] = pg

        popup = ctx.new_page()
        popup.set_viewport_size({"width": 380, "height": 640})
        popup.goto(f"chrome-extension://{ext_id}/popup.html")

        def send(msg):
            res = popup.evaluate("m => chrome.runtime.sendMessage(m)", msg)
            if not res.get("ok"):
                raise RuntimeError(res.get("error"))
            return res["data"]

        def tab_ids(*keys):
            tabs = popup.evaluate("() => chrome.tabs.query({})")
            urls = {f"{base}/page/{k}" for k in keys}
            return [t["id"] for t in tabs if t["url"] in urls]

        def all_tabs():
            return popup.evaluate("() => chrome.tabs.query({})")

        def groups():
            return popup.evaluate("""async () => {
                const gs = await chrome.tabGroups.query({});
                const out = {};
                for (const g of gs) out[g.title] = (await chrome.tabs.query({groupId: g.id})).map(t => t.url);
                return out;
            }""")

        # Create a task in the UI.
        popup.fill("#new-name", "Notion application")
        popup.press("#new-name", "Enter")
        popup.wait_for_selector("#detail-view:not([hidden])")
        check("creating a task in the popup opens its detail view", popup.input_value("#task-name") == "Notion application")
        state = send({"type": "getState"})["state"]
        t1 = state["tasks"][0]["id"]
        r = send({"type": "addCurrentTab", "taskId": t1, "tabIds": tab_ids("careers", "referral")})
        check("adding two tabs saves both", r["added"] == 2, r)

        # Duplicate names are rejected with a readable message.
        popup.click("#back")
        popup.fill("#new-name", "notion APPLICATION")
        popup.press("#new-name", "Enter")
        wait_msg(popup, cls='error')
        check("a duplicate task name is rejected", "already exists" in popup.inner_text("#message"))

        popup.fill("#new-name", "CS 128 quiz")
        popup.press("#new-name", "Enter")
        popup.wait_for_selector("#detail-view:not([hidden])")
        t2 = [t for t in send({"type": "getState"})["state"]["tasks"] if t["name"] == "CS 128 quiz"][0]["id"]
        send({"type": "addCurrentTab", "taskId": t2, "tabIds": tab_ids("quiz")})

        # Open task 1 from the UI: its pages are already open, so they are grouped, not duplicated.
        before = len(all_tabs())
        popup.click("#back")
        popup.click(f"#tasks li[data-id='{t1}']")
        popup.click("#open-task")
        wait_msg(popup, starts='Task opened', timeout=10)
        g = groups()
        check("opening a task groups its tabs under the task name",
              sorted(g.get("Notion application", [])) == sorted([f"{base}/page/careers", f"{base}/page/referral"]), g)
        check("pages that were already open are reused, not reopened", len(all_tabs()) == before, f"{before} -> {len(all_tabs())}")

        # Navigate inside the task, then switch tasks.
        web["careers"].goto(f"{base}/page/blog")
        send({"type": "openTask", "taskId": t2})
        time.sleep(0.5)
        g = groups()
        urls = [t["url"] for t in all_tabs()]
        check("switching tasks closes the previous task's tabs", "Notion application" not in g and f"{base}/page/referral" not in urls, g)
        check("the new task's tabs are grouped", g.get("CS 128 quiz") == [f"{base}/page/quiz"], g)
        check("tabs that belong to no task are left open", f"{base}/page/mail" in urls)

        # Switch back: the page visited inside the task was saved.
        send({"type": "openTask", "taskId": t1})
        time.sleep(0.5)
        g = groups()
        saved = [t["url"] for t in [x for x in send({"type": "getState"})["state"]["tasks"] if x["id"] == t1][0]["tabs"]]
        check("reopening a task restores the pages it had, including navigation", saved == [f"{base}/page/blog", f"{base}/page/referral"], saved)
        check("reopened pages come back in the task's group",
              sorted(g.get("Notion application", [])) == sorted([f"{base}/page/blog", f"{base}/page/referral"]), g)
        check("the other task's tabs were closed", "CS 128 quiz" not in g, g)

        # Sync to Notion from the UI.
        popup.reload()
        popup.click(f"#tasks li[data-id='{t1}']")
        popup.select_option("#status", "waiting")
        wait_msg(popup, equals='Status saved')
        popup.click("#sync")
        wait_msg(popup, equals='Synced to Notion', timeout=10)
        log = mock_log(base)
        posts = [e for e in log["log"] if e["method"] == "POST" and e["path"] == "/v1/pages"]
        check("first sync creates one Notion page", len(posts) == 1, len(posts))
        props = posts[0]["body"]["properties"]
        check("the page has the task's name, status and tab count",
              props["Name"]["title"][0]["text"]["content"] == "Notion application"
              and props["Status"]["select"]["name"] == "Waiting" and props["Tabs"]["number"] == 2, props)
        marks = [b["bookmark"]["url"] for b in posts[0]["body"]["children"] if b["type"] == "bookmark"]
        check("the page body lists the task's links", marks == [f"{base}/page/blog", f"{base}/page/referral"], marks)
        check("requests use the token and Notion-Version header",
              posts[0]["auth"] == "Bearer secret_test" and posts[0]["version"] == "2022-06-28")

        # Notes, then re-sync: same page updated, body replaced (old blocks deleted across pages of results).
        popup.fill("#notes", "Referral from Sam")
        popup.press("#notes", "Tab")
        wait_msg(popup, equals='Notes saved')
        popup.click("#sync")
        wait_msg(popup, equals='Synced to Notion', timeout=10)
        log = mock_log(base)
        page_id = list(log["pages"].keys())
        check("re-sync updates the same page instead of creating another", len(page_id) == 1, page_id)
        body = log["children"][page_id[0]]
        kinds = [b["type"] for b in body]
        check("re-sync replaces the body with the current tabs and notes, without duplicates",
              kinds == ["heading_2", "bookmark", "bookmark", "heading_2", "paragraph"], kinds)
        gets = [e for e in log["log"] if e["method"] == "GET" and "/children" in e["path"]]
        check("listing old blocks follows Notion's pagination", any("start_cursor" in e["path"] for e in gets), [e["path"] for e in gets])

        # Summarize: the model sees the task's page text; nothing is saved until the user confirms.
        popup.click("#summarize")
        popup.wait_for_selector("#suggestion:not([hidden])", timeout=10000)
        ai = mock_log(base)["ai"]
        content = ai[-1]["body"]["messages"][0]["content"] if ai else ""
        check("the summary request includes the text of the task's open pages",
              "block model" in content and "submitted the referral" in content, content[:200])
        check("the summary request does not include pages from other tasks or untasked tabs",
              "Quiz 9" not in content and "Unrelated mail" not in content)
        check("the summary request sends the API key and version", ai and ai[-1]["headers"]["x-api-key"] == "sk-test"
              and ai[-1]["headers"]["anthropic-version"] == "2023-06-01")
        pre = [x for x in send({"type": "getState"})["state"]["tasks"] if x["id"] == t1][0]
        check("a suggestion is not saved before the user confirms", not pre.get("summary"))
        popup.screenshot(path=str(SHOTS / "popup-summary.png"))
        popup.click("#sugg-save")
        wait_msg(popup, equals='Summary saved to the task')
        post = [x for x in send({"type": "getState"})["state"]["tasks"] if x["id"] == t1][0]
        check("saving stores the summary and adds the next step to notes",
              post["summary"].startswith("The referral was submitted") and "Next step: Email Priya" in post["notes"], post["notes"])
        popup.screenshot(path=str(SHOTS / "popup-task.png"))

        popup.click("#back")
        popup.wait_for_selector("#list-view:not([hidden])")
        popup.screenshot(path=str(SHOTS / "popup-list.png"))

        # Delete needs a second click.
        popup.click(f"#tasks li[data-id='{t2}']")
        popup.click("#delete")
        still = len(send({"type": "getState"})["state"]["tasks"])
        popup.click("#delete")
        popup.wait_for_selector("#list-view:not([hidden])")
        check("delete asks for a second click, then removes the task", still == 2 and len(send({"type": "getState"})["state"]["tasks"]) == 1)

        # A bad token shows Notion's error message in the popup.
        send({"type": "saveSettings", "settings": {"notionToken": "wrong"}})
        popup.click(f"#tasks li[data-id='{t1}']")
        popup.click("#sync")
        wait_msg(popup, cls='error', timeout=10)
        check("a Notion error is shown to the user", "API token is invalid" in popup.inner_text("#message"))

        ctx.close()
    server.shutdown()

    passed = sum(ok for _, ok in checks)
    print(f"\n{passed}/{len(checks)} checks passed")
    sys.exit(0 if passed == len(checks) else 1)


if __name__ == "__main__":
    main()
