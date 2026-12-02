// Agent adapter backed by the OpenAI Chat Completions API (agents/integrations/openai.md).
//
// Every call is one stateless HTTPS request with a strict JSON schema for the reply. The model has no tools
// and no access to the workspace: it sees the source the controller passes in and returns data, so nothing
// reaches the editor or the disk except through the controller.

import {
  PlanningTurn,
  type EvidenceReference,
  type FileChange,
  type FileSnapshot,
  type FollowUpExchange,
  type PlannedFunction,
  type PlanningTurn as PlanningTurnType,
} from "../shared/schema";
import { AgentCancelledError, type AgentAdapter, type AgentCallOptions, type Decision } from "./adapter";

export const DEFAULT_OPENAI_MODEL = "gpt-6.2-astra";
const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const MAX_ANSWER_CHARS = 8000;
const MAX_QUOTE_CHARS = 1200;
const MAX_RATIONALE_CHARS = 500;

export type OpenAiAdapterOptions = {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  /** Replaced in tests; defaults to the runtime's fetch. */
  fetch?: typeof fetch;
};

type JsonSchema = Record<string, unknown>;

const ROLE = [
  "You are the planning and coding agent inside Fnthom, a VS Code extension that helps a developer understand",
  "the code an AI writes for them. The developer asks for a feature. You plan it one function (or module, route,",
  "or test file) at a time; the developer accepts or rejects each proposal before any code exists. After planning,",
  "you write the code for the accepted plan. The developer should be able to explain the result afterwards, so",
  "write for a reader who knows the language but has not seen your reasoning: plain, specific, and short.",
  "You only see the source files included in the message. You cannot run tools or read anything else.",
].join(" ");

export class OpenAiAdapter implements AgentAdapter {
  private readonly apiKey?: string;
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly controllers = new Set<AbortController>();

  constructor(options: OpenAiAdapterOptions = {}) {
    this.apiKey = options.apiKey?.trim() || undefined;
    this.model = options.model?.trim() || DEFAULT_OPENAI_MODEL;
    this.baseUrl = (options.baseUrl?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  }

  async planNext(
    request: { intent: string; context: FileSnapshot[]; history: PlannedFunction[]; lastDecision: Decision | null },
    options: AgentCallOptions,
  ): Promise<PlanningTurnType> {
    const rejected = request.lastDecision?.decision === "rejected" ? request.lastDecision : null;
    const sources = withAcceptedCode(request.context, request.history);
    const instructions = [
      "Task: propose the next single function of the plan, or report that the plan is complete.",
      "",
      "- Every earlier proposal is listed with the developer's decision. Accepted proposals are settled: build on them and do not propose them again.",
      "- Rejected proposals are designs to avoid. Never propose the same design again.",
      rejected
        ? `- The developer just rejected proposal "${rejected.functionId}"${rejected.reason ? ` and said: "${rejected.reason}"` : " without giving a reason"}. Propose a different design in its place, adjust the upcoming functions to fit it, and say in reworkNote what changed in the rest of the plan.`
        : "- Set reworkNote to null; it is only used right after a rejection.",
      "- Keep the plan small: only the functions this feature needs, typically three to seven, each one a meaningful unit rather than a small edit. If the project has tests, the last proposal is usually the tests for the feature (kind \"test\").",
      "- When every function the feature needs has been accepted, set next to null and upcoming to an empty list.",
      "- summary: one or two sentences describing the whole feature as currently planned.",
      "- upcoming: the functions you expect to propose after this one, in order.",
      "",
      "For the proposal in next:",
      "- path is workspace-relative with forward slashes. change is \"change\" only when a function with this name already exists in that file; otherwise \"new\".",
      "- signature is the declaration line as it will appear in the code. purpose is one sentence. details are a few short points on how it works: decisions, edge cases, assumptions.",
      "- calls and calledBy name the existing or planned functions it connects to.",
      "- files: the complete new content of every file this proposal creates or changes, so the developer can read the function in place in their editor. Start from the current source below, which already contains the accepted functions' code. Add or change only what this proposal covers and keep everything else exactly as it is. It may call planned functions that do not exist yet.",
      "- evidence: up to five excerpts of the existing source that show why this design fits, or an empty list. Copy the quoted lines exactly, without the line-number prefix, and give their one-based inclusive line range. Cite only files shown below. These are context for the developer, not proof.",
    ].join("\n");

    const user = [
      instructions,
      "",
      `Feature request: ${request.intent}`,
      "",
      "Earlier proposals and decisions:",
      request.history.length ? JSON.stringify(request.history.map(historyEntry), null, 2) : "(none yet)",
      "",
      "Current source, with line numbers:",
      numberedSources(sources),
    ].join("\n");

    const raw = await this.complete<RawPlanningTurn>("planning_turn", PLANNING_SCHEMA, user, options, "Planning the next function");

    const used = new Set(request.history.map((f) => f.id));
    let n = request.history.length + 1;
    while (used.has(`fn-${n}`)) n += 1;

    const next = raw.next
      ? {
          id: `fn-${n}`,
          name: raw.next.name,
          kind: raw.next.kind,
          path: cleanPath(raw.next.path),
          change: raw.next.change,
          signature: raw.next.signature,
          purpose: raw.next.purpose,
          details: raw.next.details,
          calls: raw.next.calls,
          calledBy: raw.next.calledBy,
          ...evidenceField(raw.next.evidence, sources),
          ...previewField(raw.next.files),
          ...(rejected ? { replacesId: rejected.functionId } : {}),
        }
      : null;
    const parsed = PlanningTurn.safeParse({
      summary: raw.summary,
      next,
      upcoming: next ? raw.upcoming : [],
      ...(rejected && raw.reworkNote?.trim() ? { reworkNote: raw.reworkNote.trim() } : {}),
    });
    if (!parsed.success) throw new Error(`The model's plan did not have the expected shape: ${issueText(parsed.error.issues)}`);
    return parsed.data;
  }

  async answerQuestion(
    request: { intent: string; proposal: PlannedFunction; history: FollowUpExchange[]; question: string; context: FileSnapshot[] },
    options: AgentCallOptions,
  ): Promise<string> {
    const user = [
      "Task: answer the developer's question about the proposal they are reviewing.",
      "Answer from the proposal and the source below. Do not revise the proposal, propose a new plan, or write the implementation; if the question shows the design should change, say so and let the developer reject it. Keep the answer to a few short paragraphs of plain text.",
      "",
      `Feature request: ${request.intent}`,
      "",
      "Proposal under review:",
      JSON.stringify(historyEntry(request.proposal), null, 2),
      "",
      "Earlier questions and answers about this proposal:",
      request.history.length ? request.history.map((h) => `Q: ${h.question}\nA: ${h.answer}`).join("\n\n") : "(none)",
      "",
      `Question: ${request.question}`,
      "",
      "Current source, with line numbers:",
      numberedSources(request.context),
      ...(request.proposal.preview?.length ? ["", "Code proposed for this function (each file in full):", rawSources(request.proposal.preview)] : []),
    ].join("\n");

    const raw = await this.complete<{ answer: string }>("follow_up_answer", ANSWER_SCHEMA, user, options, "Answering the question");
    const answer = raw.answer.trim().slice(0, MAX_ANSWER_CHARS);
    if (!answer) throw new Error("The model returned an empty answer.");
    return answer;
  }

  async implement(
    request: { intent: string; functions: PlannedFunction[]; context: FileSnapshot[] },
    options: AgentCallOptions,
  ): Promise<FileChange[]> {
    const sources = withAcceptedCode(request.context, request.functions);
    const user = [
      "Task: write the code for the accepted plan.",
      "",
      "- Implement every accepted proposal as designed: same file, name and signature. Rejected proposals are designs the developer turned down; do not implement them.",
      "- The current source below already contains the code the developer accepted while planning. Keep it unless it has to change for the plan to work as a whole, and complete anything still missing.",
      "- Return each file you create or change once, with its complete new content. Files you leave out stay as they are.",
      "- Change only what the plan needs. Keep the existing style, imports and formatting, and do not add dependencies the project does not already have.",
      "- Give each new function a one-sentence doc comment stating its purpose.",
      "- Paths are workspace-relative with forward slashes. Only source, test, JSON, Markdown and similar text files can be written.",
      "",
      `Feature request: ${request.intent}`,
      "",
      "Plan and decisions:",
      JSON.stringify(request.functions.map(historyEntry), null, 2),
      "",
      "Current source (each file's exact content sits between its FILE and END FILE lines):",
      rawSources(sources),
    ].join("\n");

    const raw = await this.complete<{ files: { path: string; content: string }[] }>("implementation", IMPLEMENT_SCHEMA, user, options, "Writing the code");

    const existing = new Map(request.context.filter((f) => f.exists).map((f) => [f.path, f]));
    const shown = new Map(sources.map((f) => [f.path, f.content]));
    // Accepted code waits unsaved in the editor, so its files must be written even when the model leaves them as they are.
    const accepted = new Set(request.functions.filter((f) => f.status === "accepted").flatMap((f) => (f.preview ?? []).map((p) => p.path)));
    const contents = new Map<string, string>();
    for (const file of raw.files) contents.set(cleanPath(file.path), file.content);
    for (const path of accepted) if (!contents.has(path) && shown.has(path)) contents.set(path, shown.get(path)!);

    const changes: FileChange[] = [];
    for (const [path, content] of contents) {
      const base = existing.get(path);
      if (base && base.content === content && !accepted.has(path)) continue; // the model echoed a file it did not change
      // The hash comes from the snapshot the model was shown, so the controller can tell if the file moved on since.
      changes.push(base ? { kind: "update", path, baseHash: base.contentHash, newContent: content } : { kind: "create", path, newContent: content });
    }
    if (changes.length === 0) throw new Error("The model returned no file changes for the accepted plan.");
    return changes;
  }

  async describe(
    request: { nodes: { id: string; name: string; path: string; code: string }[] },
    options: AgentCallOptions,
  ): Promise<Record<string, string>> {
    const user = [
      "Task: describe what each function below is for, in one plain sentence each, for a tooltip in a function graph.",
      "Say what it does for its callers, not how it is written. Return one entry per function, using the id given.",
      "",
      ...request.nodes.map((node) => `=== id: ${node.id}\nname: ${node.name}\nfile: ${node.path}\n${node.code}`),
    ].join("\n");

    const raw = await this.complete<{ descriptions: { id: string; description: string }[] }>("node_descriptions", DESCRIBE_SCHEMA, user, options, "Describing functions");
    const known = new Set(request.nodes.map((node) => node.id));
    const result: Record<string, string> = {};
    for (const entry of raw.descriptions) if (known.has(entry.id) && entry.description.trim()) result[entry.id] = entry.description.trim();
    return result;
  }

  cancel(): void {
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }

  dispose(): void {
    this.cancel();
  }

  private async complete<T>(name: string, schema: JsonSchema, user: string, options: AgentCallOptions, activity: string): Promise<T> {
    if (options.signal.aborted) throw new AgentCancelledError();
    if (!this.apiKey) {
      throw new Error("An OpenAI API key is required. Run 'Fnthom: Set OpenAI API Key' or set OPENAI_API_KEY, then reload the window.");
    }

    const controller = new AbortController();
    this.controllers.add(controller);
    const abort = () => controller.abort();
    options.signal.addEventListener("abort", abort, { once: true });
    options.onActivity({ kind: "status", message: `${activity} with ${this.model}` });

    try {
      const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: "system", content: ROLE },
            { role: "user", content: user },
          ],
          response_format: { type: "json_schema", json_schema: { name, strict: true, schema } },
        }),
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) throw new Error(this.httpError(response.status, text));

      const body = parseJson(text) as { choices?: { finish_reason?: string; message?: { content?: string | null; refusal?: string | null } }[] } | undefined;
      const choice = body?.choices?.[0];
      if (choice?.message?.refusal) throw new Error(`The model declined the request: ${choice.message.refusal}`);
      if (choice?.finish_reason === "length") throw new Error("The model's reply was cut off before it finished. Try a smaller feature or a model with a larger output limit.");
      const content = choice?.message?.content;
      const value = typeof content === "string" ? parseJson(content) : undefined;
      if (value === undefined || value === null || typeof value !== "object") throw new Error("The model did not return the structured reply that was requested.");
      return value as T;
    } catch (err) {
      if (controller.signal.aborted || options.signal.aborted) throw new AgentCancelledError();
      throw err;
    } finally {
      options.signal.removeEventListener("abort", abort);
      this.controllers.delete(controller);
    }
  }

  private httpError(status: number, text: string): string {
    const detail = (parseJson(text) as { error?: { message?: string } } | undefined)?.error?.message ?? text.slice(0, 300);
    if (status === 401) return "OpenAI rejected the API key. Run 'Fnthom: Set OpenAI API Key' with a valid key, then reload the window.";
    if (status === 404) return `OpenAI does not offer the model "${this.model}" to this account. Set fnthom.modelId to a model you can use. (${detail})`;
    if (status === 429) return `OpenAI rate limit or quota reached: ${detail}`;
    return `The OpenAI request failed (HTTP ${status}): ${detail}`;
  }
}

// ---------------------------------------------------------------- reply shapes

type RawEvidence = { path: string; startLine: number; endLine: number; quote: string; rationale: string };
type RawPlanningTurn = {
  summary: string;
  next: {
    name: string;
    kind: "function" | "module" | "route" | "test";
    path: string;
    change: "new" | "change";
    signature: string;
    purpose: string;
    details: string[];
    calls: string[];
    calledBy: string[];
    evidence: RawEvidence[];
    files: { path: string; content: string }[];
  } | null;
  upcoming: { name: string; summary: string }[];
  reworkNote: string | null;
};

// Strict structured output needs every property listed as required and no extra properties; fields that
// are optional in the application schema are nullable or empty lists here and are dropped afterwards.
const object = (properties: Record<string, JsonSchema>): JsonSchema => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const string: JsonSchema = { type: "string" };
const strings: JsonSchema = { type: "array", items: string };
const list = (items: JsonSchema): JsonSchema => ({ type: "array", items });

const PLANNING_SCHEMA = object({
  summary: string,
  next: {
    anyOf: [
      { type: "null" },
      object({
        name: string,
        kind: { type: "string", enum: ["function", "module", "route", "test"] },
        path: string,
        change: { type: "string", enum: ["new", "change"] },
        signature: string,
        purpose: string,
        details: strings,
        calls: strings,
        calledBy: strings,
        evidence: list(object({ path: string, startLine: { type: "integer" }, endLine: { type: "integer" }, quote: string, rationale: string })),
        files: list(object({ path: string, content: string })),
      }),
    ],
  },
  upcoming: list(object({ name: string, summary: string })),
  reworkNote: { type: ["string", "null"] },
});
const ANSWER_SCHEMA = object({ answer: string });
const IMPLEMENT_SCHEMA = object({ files: list(object({ path: string, content: string })) });
const DESCRIBE_SCHEMA = object({ descriptions: list(object({ id: string, description: string })) });

// ---------------------------------------------------------------- helpers

/** What the model needs to know about an earlier proposal. Its code is shown with the source instead. */
function historyEntry(f: PlannedFunction) {
  return {
    id: f.id,
    status: f.status,
    ...(f.rejectionReason ? { rejectionReason: f.rejectionReason } : {}),
    name: f.name,
    kind: f.kind,
    path: f.path,
    change: f.change,
    signature: f.signature,
    purpose: f.purpose,
    details: f.details,
    calls: f.calls,
    calledBy: f.calledBy,
  };
}

type SourceFile = { path: string; content: string };

/**
 * The source as the developer currently sees it. The controller's snapshots already include accepted code in
 * files that exist; a new file accepted during planning is not on disk yet, so its latest accepted preview
 * stands in for it.
 */
function withAcceptedCode(context: FileSnapshot[], history: PlannedFunction[]): SourceFile[] {
  const files = new Map<string, string>();
  for (const fn of history) if (fn.status === "accepted") for (const preview of fn.preview ?? []) files.set(preview.path, preview.content);
  for (const file of context) if (file.exists) files.set(file.path, file.content);
  return [...files].map(([path, content]) => ({ path, content })).sort((a, b) => a.path.localeCompare(b.path));
}

function previewField(files: { path: string; content: string }[]): { preview?: SourceFile[] } {
  const byPath = new Map<string, string>();
  for (const file of files) if (cleanPath(file.path)) byPath.set(cleanPath(file.path), file.content);
  return byPath.size ? { preview: [...byPath].map(([path, content]) => ({ path, content })) } : {};
}

function numberedSources(files: SourceFile[]): string {
  if (files.length === 0) return "(no source files)";
  return files
    .map((file) => `=== ${file.path}\n${file.content.split("\n").map((line, i) => `${i + 1}| ${line}`).join("\n")}`)
    .join("\n\n");
}

function rawSources(files: SourceFile[]): string {
  if (files.length === 0) return "(no source files)";
  return files.map((file) => `=== FILE: ${file.path}\n${file.content}\n=== END FILE`).join("\n\n");
}

function cleanPath(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "");
}

/**
 * Models copy text more reliably than they count lines. When a quote appears verbatim in the cited file,
 * its line range is set from where it actually is; quotes that appear nowhere are passed on unchanged so
 * the controller's check marks them as unverified.
 */
function evidenceField(evidence: RawEvidence[], files: SourceFile[]): { evidence?: EvidenceReference[] } {
  const sources = new Map(files.map((f) => [f.path, f.content.split(/\r?\n/)]));
  const kept: EvidenceReference[] = [];
  for (const item of evidence) {
    const path = cleanPath(item.path);
    const quote = item.quote.replace(/\r\n/g, "\n");
    const rationale = item.rationale.trim().slice(0, MAX_RATIONALE_CHARS);
    if (!quote.trim() || quote.length > MAX_QUOTE_CHARS || !rationale) continue;
    let startLine = Math.max(1, Math.trunc(item.startLine) || 1);
    let endLine = Math.max(startLine, Math.trunc(item.endLine) || startLine);

    const lines = sources.get(path);
    if (lines) {
      const wanted = quote.trim();
      const height = wanted.split("\n").length;
      let best: number | undefined;
      for (let i = 0; i + height <= lines.length; i += 1) {
        if (lines.slice(i, i + height).join("\n").trim() !== wanted) continue;
        if (best === undefined || Math.abs(i + 1 - startLine) < Math.abs(best + 1 - startLine)) best = i;
      }
      if (best !== undefined) {
        startLine = best + 1;
        endLine = best + height;
      }
    }
    kept.push({ path, startLine, endLine, quote, rationale });
    if (kept.length === 5) break;
  }
  return kept.length ? { evidence: kept } : {};
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function issueText(issues: { path: (string | number)[]; message: string }[]): string {
  return issues
    .slice(0, 5)
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
    .join("; ");
}
