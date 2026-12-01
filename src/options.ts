const FIELDS = ["notionToken", "notionDatabase", "anthropicKey", "model", "notionBase", "aiBase"] as const;

const input = (id: string) => document.getElementById(id) as HTMLInputElement;
const msg = document.getElementById("message")!;

async function send(m: Record<string, unknown>): Promise<any> {
  const res = await chrome.runtime.sendMessage(m);
  if (!res?.ok) throw new Error(res?.error || "Something went wrong");
  return res.data;
}

function say(text: string, isError = false): void {
  msg.textContent = text;
  msg.className = isError ? "error" : "";
}

function collect(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of FIELDS) out[f] = input(f).value.trim();
  return out;
}

async function load(): Promise<void> {
  const { settings } = await send({ type: "getSettings" });
  for (const f of FIELDS) input(f).value = settings[f] ?? "";
}

document.getElementById("save")!.addEventListener("click", async () => {
  try {
    await send({ type: "saveSettings", settings: collect() });
    say("Saved");
  } catch (e) {
    say((e as Error).message, true);
  }
});

document.getElementById("check")!.addEventListener("click", async () => {
  try {
    await send({ type: "saveSettings", settings: collect() });
    say("Checking…");
    const { problems } = await send({ type: "checkNotion" });
    say(problems.length ? problems.join(". ") : "Database is ready to sync.", problems.length > 0);
  } catch (e) {
    say((e as Error).message, true);
  }
});

load().catch((e) => say(e.message, true));
