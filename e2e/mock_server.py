"""Local stand-in for the web pages, the Notion API and the Anthropic API, used by the end-to-end test.

It implements the Notion endpoints Case Layer calls (with page_size pagination and
block children) and records every API request so the test can check exactly what
the extension sent.
"""
import json
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

PAGES = {
    "/page/careers": ("Notion careers", "Software Engineer Intern, Summer 2027. Applications close January 15. Teams: AI, Product, Infra."),
    "/page/referral": ("Referral thread", "Sam said he submitted the referral on November 28 and the recruiter is Priya."),
    "/page/blog": ("Engineering blog", "How Notion's block model stores pages as trees of blocks."),
    "/page/quiz": ("CS 128 quiz topics", "Quiz 9 covers linked lists, iterators and the rule of three."),
    "/page/mail": ("Inbox", "Unrelated mail that belongs to no task."),
}

DB_ID = "0123456789abcdef0123456789abcdef"


class State:
    def __init__(self):
        self.lock = threading.Lock()
        self.log = []          # every API request: method, path, body
        self.pages = {}        # page_id -> properties
        self.children = {}     # block parent id -> list of (block_id, block)
        self.ai_requests = []


STATE = State()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, status, body, ctype="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}") if n else None

    def _record(self, body):
        with STATE.lock:
            STATE.log.append({"method": self.command, "path": self.path, "body": body,
                              "auth": self.headers.get("Authorization"), "version": self.headers.get("Notion-Version")})

    def _notion_auth_ok(self):
        if self.headers.get("Authorization") != "Bearer secret_test":
            self._send(401, {"object": "error", "code": "unauthorized", "message": "API token is invalid."})
            return False
        return True

    def do_GET(self):
        url = urlparse(self.path)
        if url.path in PAGES:
            title, text = PAGES[url.path]
            html = f"<!doctype html><title>{title}</title><h1>{title}</h1><p>{text}</p>"
            return self._send(200, html.encode(), "text/html")
        if url.path == "/__log":
            with STATE.lock:
                return self._send(200, {"log": STATE.log, "pages": STATE.pages, "ai": STATE.ai_requests,
                                        "children": {k: [b for _, b in v] for k, v in STATE.children.items()}})
        self._record(None)
        if not self._notion_auth_ok():
            return
        parts = url.path.strip("/").split("/")
        if parts[:2] == ["v1", "databases"]:
            if parts[2] != DB_ID:
                return self._send(404, {"code": "object_not_found", "message": "Could not find database"})
            return self._send(200, {"object": "database", "id": DB_ID, "properties": {
                "Name": {"type": "title"}, "Status": {"type": "select"},
                "Tabs": {"type": "number"}, "Last active": {"type": "date"}}})
        if parts[:2] == ["v1", "blocks"] and parts[3] == "children":
            q = parse_qs(url.query)
            size = int(q.get("page_size", ["100"])[0])
            start = int(q.get("start_cursor", ["0"])[0])
            # Serve at most 2 blocks per page so the extension has to follow next_cursor.
            size = min(size, 2)
            with STATE.lock:
                items = STATE.children.get(parts[2], [])
                chunk = items[start:start + size]
                more = start + size < len(items)
            return self._send(200, {"results": [{"id": bid, **b} for bid, b in chunk], "has_more": more,
                                    "next_cursor": str(start + size) if more else None})
        self._send(404, {"code": "invalid_request_url", "message": "Unknown route"})

    def do_POST(self):
        body = self._body()
        url = urlparse(self.path)
        if url.path == "/v1/messages":
            with STATE.lock:
                STATE.ai_requests.append({"headers": {k: self.headers.get(k) for k in ("x-api-key", "anthropic-version")},
                                          "body": body})
            if self.headers.get("x-api-key") != "sk-test":
                return self._send(401, {"error": {"message": "invalid x-api-key"}})
            text = json.dumps({"summary": "The referral was submitted on November 28 and applications close January 15.",
                               "nextStep": "Email Priya to confirm the referral arrived."})
            return self._send(200, {"content": [{"type": "text", "text": text}]})
        self._record(body)
        if not self._notion_auth_ok():
            return
        if url.path == "/v1/pages":
            if body["parent"]["database_id"] != DB_ID:
                return self._send(404, {"code": "object_not_found", "message": "Could not find database"})
            pid = str(uuid.uuid4())
            with STATE.lock:
                STATE.pages[pid] = body["properties"]
                STATE.children[pid] = [(str(uuid.uuid4()), b) for b in body.get("children", [])]
            return self._send(200, {"object": "page", "id": pid})
        self._send(404, {"message": "Unknown route"})

    def do_PATCH(self):
        body = self._body()
        self._record(body)
        if not self._notion_auth_ok():
            return
        parts = urlparse(self.path).path.strip("/").split("/")
        if parts[:2] == ["v1", "pages"]:
            with STATE.lock:
                if parts[2] not in STATE.pages:
                    return self._send(404, {"code": "object_not_found", "message": "Could not find page"})
                STATE.pages[parts[2]] = body["properties"]
            return self._send(200, {"object": "page", "id": parts[2], "archived": False})
        if parts[:2] == ["v1", "blocks"] and parts[3] == "children":
            if len(body["children"]) > 100:
                return self._send(400, {"code": "validation_error", "message": "children length should be <= 100"})
            with STATE.lock:
                STATE.children.setdefault(parts[2], []).extend((str(uuid.uuid4()), b) for b in body["children"])
            return self._send(200, {"results": []})
        self._send(404, {"message": "Unknown route"})

    def do_DELETE(self):
        self._record(None)
        if not self._notion_auth_ok():
            return
        parts = urlparse(self.path).path.strip("/").split("/")
        with STATE.lock:
            for parent, items in STATE.children.items():
                for i, (bid, _) in enumerate(items):
                    if bid == parts[2]:
                        items.pop(i)
                        return self._send(200, {"object": "block", "id": bid, "archived": True})
        self._send(404, {"code": "object_not_found", "message": "Could not find block"})


def start(port=0):
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server
