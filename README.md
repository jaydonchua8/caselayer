# Case Layer

A Chrome extension that organizes browsing around tasks instead of tabs. Each task keeps its own set of pages, opens them back as a tab group with one click, syncs to a Notion database, and can summarize its open pages with an LLM.

<p>
  <img src="docs/popup-list.png" width="340" alt="Task list">
  <img src="docs/popup-task.png" width="340" alt="Task detail">
</p>

## What it does

- **Tasks hold tabs.** Create a task, then add the current tab or every tab in the window. URLs are normalized (tracking parameters, fragments and trailing slashes removed) so the same page is never saved twice.
- **One-click switching.** Opening a task saves the pages of the task you were on, closes its tabs, and opens the new task's pages in a named tab group. Pages that are already open are moved into the group instead of reopened, and tabs that belong to no task are never touched.
- **Notion sync.** Each task becomes a page in your Notion database with its name, status, tab count and last active date, plus a body with a bookmark for each link, the summary and your notes. Syncing again updates the same page and replaces its body, so nothing is duplicated.
- **Summarize and suggest a next step.** Reads the text of the task's open pages, sends it to the Anthropic API and shows a short summary and a suggested next step. Nothing is saved until you click **Save to task**.

## Install

1. Clone this repo. The compiled extension is already in `dist/`.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose the repo folder.
3. Pin Case Layer to the toolbar.

To build from source instead: `npm install && npm run build` (TypeScript only, no runtime dependencies).

## Set up Notion sync

1. Go to [notion.so/my-integrations](https://www.notion.so/my-integrations), create an internal integration and copy its token.
2. Create a database with these properties (names must match):

   | Property | Type |
   |---|---|
   | Name | Title |
   | Status | Select |
   | Tabs | Number |
   | Last active | Date |

3. In the database, open **...** > **Connections** and add your integration.
4. In Case Layer's **Settings**, paste the token and the database link, then click **Check database**. It reports any missing or mistyped properties.

## Set up summaries

Paste an Anthropic API key in **Settings**. The default model is `claude-haiku-5-5`, and you can change it there. The first time you click **Summarize pages**, Chrome asks for permission to read page content; that permission is optional and only requested then.

Keys and tokens are stored in `chrome.storage.local` on your machine and are only sent to Notion and Anthropic.

## Tests

```
npm test             # 28 unit tests: task logic, URL normalization, Notion requests, AI parsing
npm run e2e          # 27 end-to-end checks in real headless Chrome
```

The end-to-end run loads the built extension into Chrome with Playwright and drives the popup against local stand-ins for web pages, the Notion API and the Anthropic API, so it needs no keys (it does need `pip install playwright` and Chrome; set `CHROME` if it isn't at `/usr/bin/google-chrome`). It checks task switching and tab grouping, both the first sync and a re-sync (including Notion's paginated block listing), that the summary request only contains the current task's pages, that nothing is saved before confirming, and that API errors reach the user.

## Layout

```
src/core/url.ts      URL normalization
src/core/tasks.ts    pure task state and the switch plan (which tabs to close, adopt, open)
src/core/notion.ts   Notion API client: database check, create/update page, replace body
src/core/ai.ts       prompt budget, Anthropic request, response parsing
src/background.ts    service worker: tabs, tab groups, storage, message handlers
src/popup.ts         popup UI
src/options.ts       settings page
```

## License

MIT
