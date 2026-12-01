// Task summary with an LLM. The model only proposes text; the popup shows it
// and nothing is saved until the user clicks Save.

import type { Task } from "./tasks.js";
import type { FetchLike } from "./notion.js";

export const DEFAULT_AI_BASE = "https://api.anthropic.com";
export const DEFAULT_MODEL = "claude-haiku-5-5";
export const PER_PAGE_CHARS = 4000;
export const TOTAL_CHARS = 24000;

export interface PageText {
  url: string;
  title: string;
  text: string;
}

export interface Suggestion {
  summary: string;
  nextStep: string;
}

export class AiError extends Error {}

/** Trims each page and the whole set to a fixed budget so requests stay small and predictable. */
export function budgetPages(pages: PageText[], perPage = PER_PAGE_CHARS, total = TOTAL_CHARS): PageText[] {
  const out: PageText[] = [];
  let used = 0;
  for (const p of pages) {
    const room = total - used;
    if (room <= 0) break;
    const text = p.text.replace(/\s+/g, " ").trim().slice(0, Math.min(perPage, room));
    if (!text) continue;
    out.push({ ...p, text });
    used += text.length;
  }
  return out;
}

export const SYSTEM_PROMPT =
  "You help someone keep track of one task they are working on in their browser. " +
  "You get the task name, their notes, and the text of the pages they have open for it. " +
  'Reply with only a JSON object: {"summary": "...", "nextStep": "..."}. ' +
  "summary: at most 4 plain sentences on where the task stands, using only facts from the pages and notes. " +
  "nextStep: one concrete action they could take next. Do not invent deadlines, names or numbers.";

export function buildRequest(task: Task, pages: PageText[], model: string) {
  const kept = budgetPages(pages);
  if (kept.length === 0) throw new AiError("None of this task's open pages had readable text");
  const body = [
    `Task: ${task.name}`,
    `Status: ${task.status}`,
    task.notes.trim() ? `Notes:\n${task.notes.trim()}` : "Notes: (none)",
    ...kept.map((p, i) => `--- Page ${i + 1}: ${p.title} (${p.url})\n${p.text}`),
  ].join("\n\n");
  return {
    model: model.trim() || DEFAULT_MODEL,
    max_tokens: 400,
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: body }],
  };
}

/** Pulls the JSON object out of the model's reply and checks both fields are present. */
export function parseSuggestion(text: string): Suggestion {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new AiError("The model's reply wasn't in the expected format");
  let data: any;
  try {
    data = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new AiError("The model's reply wasn't valid JSON");
  }
  const summary = typeof data.summary === "string" ? data.summary.trim() : "";
  const nextStep = typeof data.nextStep === "string" ? data.nextStep.trim() : "";
  if (!summary) throw new AiError("The model's reply had no summary");
  return { summary: summary.slice(0, 1500), nextStep: nextStep.slice(0, 300) };
}

export interface AiOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  fetch: FetchLike;
}

export async function suggest(task: Task, pages: PageText[], opts: AiOptions): Promise<Suggestion> {
  if (!opts.apiKey.trim()) throw new AiError("Add an Anthropic API key in Settings first");
  const req = buildRequest(task, pages, opts.model || DEFAULT_MODEL);
  const res = await opts.fetch((opts.baseUrl || DEFAULT_AI_BASE).replace(/\/$/, "") + "/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": opts.apiKey.trim(),
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
      "content-type": "application/json",
    },
    body: JSON.stringify(req),
  });
  const data: any = await res.json().catch(() => ({}));
  if (res.status < 200 || res.status >= 300) {
    throw new AiError(data?.error?.message || `The model API returned HTTP ${res.status}`);
  }
  const text = (data.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
  return parseSuggestion(text);
}
