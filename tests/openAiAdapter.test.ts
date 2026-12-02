import { describe, expect, it } from "vitest";
import { AgentCancelledError } from "../src/agent/adapter";
import { OpenAiAdapter } from "../src/agent/openAiAdapter";
import { PlanningTurn, type FileSnapshot, type PlannedFunction } from "../src/shared/schema";
import { contentHash } from "../src/workspace/hash";

const APP = ["export function createApp(deps) {", "  return deps.upstream.fetchForecast;", "}", ""].join("\n");
const context: FileSnapshot[] = [{ path: "src/app.ts", exists: true, content: APP, contentHash: contentHash(APP) }];

const proposal = (overrides: Record<string, unknown> = {}) => ({
  name: "createTtlCache",
  kind: "function",
  path: "./src/cache.ts",
  change: "new",
  signature: "export function createTtlCache()",
  purpose: "Store forecasts for a short time.",
  details: ["Entries expire after 60 seconds."],
  calls: [],
  calledBy: ["createApp"],
  evidence: [],
  files: [],
  ...overrides,
});

const accepted: PlannedFunction = {
  id: "fn-1",
  name: "createTtlCache",
  kind: "function",
  path: "src/cache.ts",
  change: "new",
  signature: "export function createTtlCache()",
  purpose: "Store forecasts for a short time.",
  details: [],
  calls: [],
  calledBy: [],
  status: "accepted",
};

type Sent = { url: string; headers: Record<string, string>; body: { model: string; messages: { role: string; content: string }[]; response_format: { type: string; json_schema: { name: string; strict: boolean } } } };

/** An adapter whose HTTP layer answers with the given structured reply and records what was sent. */
function adapterReplying(reply: unknown, init: { status?: number; raw?: unknown; model?: string } = {}) {
  const sent: Sent[] = [];
  const fetchStub = (async (url: unknown, request?: RequestInit) => {
    sent.push({ url: String(url), headers: request!.headers as Record<string, string>, body: JSON.parse(String(request!.body)) });
    const payload = init.raw ?? { choices: [{ finish_reason: "stop", message: { content: JSON.stringify(reply) } }] };
    return new Response(JSON.stringify(payload), { status: init.status ?? 200 });
  }) as typeof fetch;
  return { agent: new OpenAiAdapter({ apiKey: "test-key", model: init.model, fetch: fetchStub }), sent };
}

const options = (signal: AbortSignal = new AbortController().signal) => {
  const activity: string[] = [];
  return { operationId: "op", signal, onActivity: (event: { message: string }) => void activity.push(event.message), activity };
};

describe("OpenAiAdapter", () => {
  it("requires an API key before any request is sent", async () => {
    const agent = new OpenAiAdapter({ fetch: (() => Promise.reject(new Error("should not be called"))) as typeof fetch });
    await expect(agent.planNext({ intent: "Cache it", context, history: [], lastDecision: null }, options())).rejects.toThrow(/OpenAI API key/);
  });

  it("asks for a strict structured reply and turns it into a valid planning turn", async () => {
    const { agent, sent } = adapterReplying({
      summary: "Cache forecasts.",
      next: proposal(),
      upcoming: [{ name: "createApp", summary: "Wire the cache in." }],
      reworkNote: null,
    }, { model: "some-model" });
    const call = options();

    const turn = await agent.planNext({ intent: "Cache it", context, history: [], lastDecision: null }, call);

    expect(PlanningTurn.safeParse(turn).success).toBe(true);
    expect(turn.next).toMatchObject({ id: "fn-1", path: "src/cache.ts", name: "createTtlCache" });
    expect(turn.next).not.toHaveProperty("preview"); // the model returned no files
    expect(turn).not.toHaveProperty("reworkNote");
    expect(sent[0]!.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(sent[0]!.headers.Authorization).toBe("Bearer test-key");
    expect(sent[0]!.body.model).toBe("some-model");
    expect(sent[0]!.body.response_format).toMatchObject({ type: "json_schema", json_schema: { name: "planning_turn", strict: true } });
    expect(sent[0]!.body.messages[1]!.content).toContain("1| export function createApp(deps) {");
    expect(call.activity[0]).toContain("some-model");
  });

  it("assigns ids itself and links a rework to the rejected proposal", async () => {
    const { agent, sent } = adapterReplying({ summary: "Cache forecasts.", next: proposal({ name: "createLruCache" }), upcoming: [], reworkNote: "The cache is now bounded." });
    const history: PlannedFunction[] = [{ ...accepted, status: "rejected", rejectionReason: "memory must stay bounded" }];

    const turn = await agent.planNext(
      { intent: "Cache it", context, history, lastDecision: { functionId: "fn-1", decision: "rejected", reason: "memory must stay bounded" } },
      options(),
    );

    expect(turn.next).toMatchObject({ id: "fn-2", replacesId: "fn-1" });
    expect(turn.reworkNote).toBe("The cache is now bounded.");
    expect(sent[0]!.body.messages[1]!.content).toContain("memory must stay bounded");
  });

  it("moves a verbatim quote to the lines where it really is and leaves unknown quotes alone", async () => {
    const { agent } = adapterReplying({
      summary: "Cache forecasts.",
      next: proposal({
        evidence: [
          { path: "src/app.ts", startLine: 7, endLine: 7, quote: "  return deps.upstream.fetchForecast;", rationale: "The provider call to wrap." },
          { path: "src/app.ts", startLine: 1, endLine: 1, quote: "const invented = true;", rationale: "Not in the file." },
        ],
      }),
      upcoming: [],
      reworkNote: null,
    });

    const turn = await agent.planNext({ intent: "Cache it", context, history: [], lastDecision: null }, options());

    expect(turn.next!.evidence).toEqual([
      { path: "src/app.ts", startLine: 2, endLine: 2, quote: "  return deps.upstream.fetchForecast;", rationale: "The provider call to wrap." },
      { path: "src/app.ts", startLine: 1, endLine: 1, quote: "const invented = true;", rationale: "Not in the file." },
    ]);
  });

  it("reports a finished plan as next: null with nothing upcoming", async () => {
    const { agent } = adapterReplying({ summary: "Done.", next: null, upcoming: [{ name: "stale", summary: "ignored" }], reworkNote: null });
    const turn = await agent.planNext({ intent: "Cache it", context, history: [accepted], lastDecision: { functionId: "fn-1", decision: "accepted" } }, options());
    expect(turn).toEqual({ summary: "Done.", next: null, upcoming: [] });
  });

  it("builds file changes against the snapshots the model was shown", async () => {
    const changed = APP.replace("fetchForecast", "cachedForecast");
    const { agent, sent } = adapterReplying({
      files: [
        { path: "src/app.ts", content: changed },
        { path: "src/cache.ts", content: "export function createTtlCache() {}\n" },
      ],
    });

    const files = await agent.implement({ intent: "Cache it", functions: [accepted], context }, options());

    expect(files).toEqual([
      { kind: "update", path: "src/app.ts", baseHash: contentHash(APP), newContent: changed },
      { kind: "create", path: "src/cache.ts", newContent: "export function createTtlCache() {}\n" },
    ]);
    // The implementation prompt carries exact file content, not line-numbered text.
    expect(sent[0]!.body.messages[1]!.content).toContain(`=== FILE: src/app.ts\n${APP}`);
  });

  it("passes the proposed code on as a preview and shows accepted new files to later turns", async () => {
    const cache = "export function createTtlCache() {}\n";
    const { agent, sent } = adapterReplying({
      summary: "Cache forecasts.",
      next: proposal({ name: "withCache", path: "src/cachedUpstream.ts", files: [{ path: "./src/cachedUpstream.ts", content: "export const withCache = 1;\n" }] }),
      upcoming: [],
      reworkNote: null,
    });
    const history: PlannedFunction[] = [{ ...accepted, preview: [{ path: "src/cache.ts", content: cache }] }];

    const turn = await agent.planNext({ intent: "Cache it", context, history, lastDecision: { functionId: "fn-1", decision: "accepted" } }, options());

    expect(turn.next!.preview).toEqual([{ path: "src/cachedUpstream.ts", content: "export const withCache = 1;\n" }]);
    // src/cache.ts is not on disk yet, so the accepted preview stands in for it.
    expect(sent[0]!.body.messages[1]!.content).toContain("=== src/cache.ts\n1| export function createTtlCache() {}");
  });

  it("writes accepted code even when the model leaves those files out or unchanged", async () => {
    const cache = "export function createTtlCache() {}\n";
    const { agent } = adapterReplying({ files: [{ path: "src/app.ts", content: APP }] });
    const functions: PlannedFunction[] = [
      { ...accepted, preview: [{ path: "src/cache.ts", content: cache }] },
      { ...accepted, id: "fn-2", name: "createApp", path: "src/app.ts", change: "change", preview: [{ path: "src/app.ts", content: APP }] },
    ];

    const files = await agent.implement({ intent: "Cache it", functions, context }, options());

    expect(files).toEqual([
      { kind: "update", path: "src/app.ts", baseHash: contentHash(APP), newContent: APP },
      { kind: "create", path: "src/cache.ts", newContent: cache },
    ]);
  });

  it("drops files the model returned unchanged and fails when nothing is left", async () => {
    const { agent } = adapterReplying({ files: [{ path: "src/app.ts", content: APP }] });
    await expect(agent.implement({ intent: "Cache it", functions: [accepted], context }, options())).rejects.toThrow(/no file changes/);
  });

  it("returns follow-up answers and node descriptions as plain data", async () => {
    const answering = adapterReplying({ answer: "  Because forecasts change slowly.  " });
    const answer = await answering.agent.answerQuestion(
      { intent: "Cache it", proposal: { ...accepted, status: "proposed" }, history: [], question: "Why a TTL?", context },
      options(),
    );
    expect(answer).toBe("Because forecasts change slowly.");

    const describing = adapterReplying({ descriptions: [{ id: "src/app.ts#createApp", description: "Builds the app." }, { id: "unknown", description: "Ignored." }] });
    const described = await describing.agent.describe({ nodes: [{ id: "src/app.ts#createApp", name: "createApp", path: "src/app.ts", code: APP }] }, options());
    expect(described).toEqual({ "src/app.ts#createApp": "Builds the app." });
  });

  it("explains rejected keys, unavailable models, refusals and cut-off replies", async () => {
    const request = { intent: "Cache it", context, history: [], lastDecision: null };
    const failing = (status: number) => adapterReplying(null, { status, raw: { error: { message: "details from OpenAI" } }, model: "missing-model" }).agent;

    await expect(failing(401).planNext(request, options())).rejects.toThrow(/rejected the API key/);
    await expect(failing(404).planNext(request, options())).rejects.toThrow(/"missing-model".*fnthom\.modelId/);
    await expect(failing(500).planNext(request, options())).rejects.toThrow(/HTTP 500.*details from OpenAI/);

    const refusing = adapterReplying(null, { raw: { choices: [{ finish_reason: "stop", message: { content: null, refusal: "I can't help with that." } }] } });
    await expect(refusing.agent.planNext(request, options())).rejects.toThrow(/declined.*can't help/);
    const truncated = adapterReplying(null, { raw: { choices: [{ finish_reason: "length", message: { content: '{"summary":' } }] } });
    await expect(truncated.agent.planNext(request, options())).rejects.toThrow(/cut off/);
  });

  it("stops the request when the operation is cancelled", async () => {
    const abort = new AbortController();
    const hanging = ((_url: unknown, request?: RequestInit) =>
      new Promise((_resolve, reject) => request!.signal!.addEventListener("abort", () => reject(new Error("aborted"))))) as typeof fetch;
    const agent = new OpenAiAdapter({ apiKey: "test-key", fetch: hanging });

    const pending = agent.planNext({ intent: "Cache it", context, history: [], lastDecision: null }, options(abort.signal));
    abort.abort();
    await expect(pending).rejects.toBeInstanceOf(AgentCancelledError);

    const second = agent.planNext({ intent: "Cache it", context, history: [], lastDecision: null }, options());
    agent.cancel();
    await expect(second).rejects.toBeInstanceOf(AgentCancelledError);
  });
});
