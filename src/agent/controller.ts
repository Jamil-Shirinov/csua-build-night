// Authoritative session state machine (application-spec.md, section 6).
//
// idle -> planning -> reviewing --accept--> planning -> ... (agent says the plan is complete)
//                     reviewing --reject--> reworking -> reviewing
//      -> implementing -> checking -> done
// While planning, the graph is the current code plus the accepted functions, rebuilt every planning turn.
// Accepted code waits unsaved in the editor; nothing is saved until the whole plan is implemented. Because of
// that, "before" (for diffs and new/changed marking) is the code as it was when the feature started.
// Failures go to needsAttention with a retry. One agent turn or mutation runs at a time, every action carries
// the state revision the UI saw, and results from superseded or cancelled operations are dropped.

import type { ActivityEvent } from "../shared/messages";
import {
  FileChangeSet,
  FollowUpExchange,
  PlanningTurn,
  emptyState,
  type ApplicationState,
  type CheckResult,
  type CodeGraph,
  type FeaturePlan,
  type FileSnapshot,
  type Phase,
  type RecoverableError,
} from "../shared/schema";
import { annotateGraph, buildCodeGraph } from "../workspace/codeGraph";
import { validateChanges } from "../workspace/edits";
import { contentHash } from "../workspace/hash";
import { projectPlan } from "../workspace/plannedGraph";
import { MAX_SOURCE_BYTES, type WorkspacePort } from "../workspace/port";
import { AgentCancelledError, type AgentAdapter, type AgentCallOptions, type Decision } from "./adapter";
import { verifyProposalEvidence } from "./evidence";

export type ControllerEvents = {
  onState: (state: ApplicationState) => void;
  onActivity: (event: ActivityEvent) => void;
};

export class GuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuardError";
  }
}

type Guard = { sessionId: string; expectedRevision: number };
type Graph = Omit<CodeGraph, "builtAt">;

const BUSY_PHASES: ReadonlySet<Phase> = new Set(["planning", "reworking", "implementing", "checking"]);
/** How much source the agent is shown while planning and implementing. */
const MAX_CONTEXT_BYTES = 512 * 1024;
const MAX_DESCRIBED_NODES = 60;

export class SessionController {
  private state: ApplicationState;
  private abort: AbortController | null = null;
  private operationCounter = 0;
  private resultCounter = 0;
  private intent = "";
  private lastDecision: Decision | null = null;
  /** What "Try again" does in needsAttention. */
  private retryAction: (() => Promise<void>) | null = null;
  /** Source files when the feature started, before any proposal reached the editor. */
  private startFiles = new Map<string, FileSnapshot>();
  /** "Before" contents of the files the feature wrote, for "view changes" diffs. */
  private baselines = new Map<string, FileSnapshot>();
  /** The graph when the feature started, so the result can mark new and changed functions. */
  private baselineGraph: Graph | null = null;
  /** Agent descriptions of functions, kept so graph rebuilds after edits do not ask again. */
  private descriptions: Record<string, string> = {};
  /**
   * Each file as it was before the latest prompt first previewed or wrote it, for Reset. Kept across
   * "Cancel" (which never touches files) and cleared when the next prompt starts or Reset succeeds.
   */
  private originals = new Map<string, FileSnapshot>();
  private writing = false;

  constructor(
    private readonly agent: AgentAdapter,
    private readonly workspace: WorkspacePort,
    private readonly events: ControllerEvents,
    init: { sessionId: string; workspaceId: string },
  ) {
    this.state = emptyState(init.sessionId, init.workspaceId);
  }

  getState(): ApplicationState {
    return this.state;
  }

  /** Content of a file before this session implemented the feature; exists: false for files it created. */
  baselineFor(path: string): FileSnapshot | undefined {
    return this.baselines.get(path);
  }

  /** Rejects actions made against another session or an older state revision. */
  assertGuard(guard: { sessionId: string; expectedRevision?: number }) {
    if (guard.sessionId !== this.state.sessionId) throw new GuardError("This action belongs to a different session.");
    if (guard.expectedRevision !== undefined && guard.expectedRevision !== this.state.stateRevision) {
      throw new GuardError("The session changed since this action was made. Review the latest state and try again.");
    }
  }

  // ---------------------------------------------------------------- planning

  async startFeature(intent: string, guard: Guard): Promise<void> {
    this.assertGuard(guard);
    this.requireIdle("start a feature");
    await this.discardPendingPreview();
    this.intent = intent;
    this.lastDecision = null;
    this.baselines.clear();
    const start = await this.sourceSnapshots();
    this.startFiles = new Map(start.map((s) => [s.path, s]));
    this.baselineGraph = buildCodeGraph(start, { includeTests: true });
    // Changes from the previous prompt are kept; Reset only ever undoes the latest one.
    this.originals.clear();
    this.update({ plan: null, followUps: [], pendingQuestionId: null, applied: [], checks: [], graph: null, resettable: [] });
    await this.planTurn("planning");
  }

  async acceptFunction(functionId: string, guard: Guard): Promise<void> {
    this.decide(functionId, guard, { functionId, decision: "accepted" });
    await this.planTurn("planning", this.workspace.acceptFunctionPreview(functionId));
  }

  async rejectFunction(functionId: string, reason: string | undefined, guard: Guard): Promise<void> {
    this.decide(functionId, guard, { functionId, decision: "rejected", ...(reason ? { reason } : {}) });
    await this.planTurn("reworking", this.workspace.discardFunctionPreview(functionId));
  }

  async askQuestion(proposalId: string, question: string, guard: Guard): Promise<void> {
    this.assertGuard(guard);
    this.requireIdle("ask a follow-up question");
    const proposal = this.state.plan?.functions.find((f) => f.id === proposalId && f.status === "proposed");
    if (this.state.phase !== "reviewing" || !proposal) throw new GuardError("That proposal is no longer awaiting a decision.");
    const trimmedQuestion = question.trim();
    if (!trimmedQuestion || trimmedQuestion.length > 2000) throw new GuardError("Enter a question of 1 to 2000 characters.");

    const history = this.state.followUps.filter((exchange) => exchange.proposalId === proposalId);
    const operationId = this.begin({ pendingQuestionId: proposalId });
    try {
      const context = contextOf(await this.sourceSnapshots());
      const raw = await this.agent.answerQuestion(
        { intent: this.intent, proposal, history, question: trimmedQuestion, context },
        this.callOptions(operationId),
      );
      if (this.superseded(operationId)) return;
      const exchange = FollowUpExchange.parse({ proposalId, question: trimmedQuestion, answer: raw.trim() });
      this.update({
        followUps: [...this.state.followUps, exchange],
        pendingQuestionId: null,
        operationId: null,
      });
    } catch (err) {
      if (!this.superseded(operationId)) this.update({ pendingQuestionId: null, operationId: null });
      throw err;
    }
  }

  private decide(functionId: string, guard: Guard, decision: Decision) {
    this.assertGuard(guard);
    const plan = this.state.plan;
    const proposal = plan?.functions.find((f) => f.status === "proposed");
    if (this.state.phase !== "reviewing" || !plan || proposal?.id !== functionId) {
      throw new GuardError("That proposal was already decided or replaced.");
    }
    this.lastDecision = decision;
    this.update({
      plan: {
        ...plan,
        functions: plan.functions.map((f) =>
          f.id === functionId
            ? { ...f, status: decision.decision, ...(decision.reason ? { rejectionReason: decision.reason } : {}) }
            : f,
        ),
      },
    });
  }

  private async planTurn(busyPhase: "planning" | "reworking", preparation?: Promise<void>): Promise<void> {
    const operationId = this.begin({ phase: busyPhase });
    const intent = this.intent;
    try {
      await preparation;
      const files = await this.sourceSnapshots();
      await this.refreshPlannedGraph(operationId, files);
      const context = contextOf(files);
      const history = this.state.plan?.functions ?? [];
      const raw = await this.agent.planNext({ intent, context, history, lastDecision: this.lastDecision }, this.callOptions(operationId));
      if (this.superseded(operationId)) return;

      const parsed = PlanningTurn.safeParse(raw);
      if (!parsed.success) throw new Error(`The agent's plan did not have the expected shape: ${issueText(parsed.error.issues)}`);
      const turn = parsed.data;
      if (turn.next) turn.next = verifyProposalEvidence(turn.next, context);
      if (turn.next && history.some((f) => f.id === turn.next!.id)) throw new Error(`The agent reused the proposal id "${turn.next.id}".`);

      const plan: FeaturePlan = {
        intent,
        summary: turn.summary,
        functions: turn.next ? [...history, { ...turn.next, status: "proposed" }] : history,
        upcoming: turn.next ? turn.upcoming : [],
        reworkNote: turn.reworkNote ?? null,
      };
      if (!turn.next) {
        this.update({ plan });
        if (!plan.functions.some((f) => f.status === "accepted")) {
          return this.attention(operationId, { stage: "planning", message: "The plan ended without any accepted functions.", nextAction: "Start over with a different request." }, null);
        }
        return this.implement(operationId);
      }
      // The preview puts code into these files' editors (kept there once accepted), so remember them for Reset first.
      const previewed = await this.workspace.snapshot((turn.next.preview ?? []).map((file) => file.path));
      if (this.superseded(operationId)) return;
      this.rememberOriginals(previewed);
      await this.workspace.previewFunction({ ...turn.next, status: "proposed" });
      this.update({ plan, phase: "reviewing", operationId: null });
    } catch (err) {
      if (this.superseded(operationId)) return;
      const cancelled = err instanceof AgentCancelledError;
      this.attention(
        operationId,
        {
          stage: cancelled ? "planning" : "invalid-output",
          message: cancelled ? "Planning was cancelled." : errorText(err),
          nextAction: "Try again to continue planning from the last decision, or start over.",
        },
        () => this.planTurn(busyPhase),
      );
    }
  }

  // ---------------------------------------------------------------- implementation

  private async implement(operationId: string): Promise<void> {
    const plan = this.state.plan!;
    this.update({ phase: "implementing", error: null });
    const retry = () => this.implement(this.begin({ phase: "implementing" }));
    try {
      this.emitActivity(operationId, "status", "Reading the current code");
      const sources = await this.sourceSnapshots();
      const context = contextOf(sources);
      this.baselineGraph ??= buildCodeGraph(sources, { includeTests: true });
      const raw = await this.agent.implement({ intent: plan.intent, functions: plan.functions, context }, this.callOptions(operationId));
      if (this.superseded(operationId)) return;

      const parsed = FileChangeSet.safeParse(raw);
      if (!parsed.success) throw new Error(`The generated changes did not have the expected shape: ${issueText(parsed.error.issues)}`);
      const files = parsed.data;
      const paths = files.map((f) => f.path);

      const dirty = await this.workspace.dirtyPaths(paths);
      if (dirty.length) {
        return this.attention(
          operationId,
          { stage: "save", message: `Unsaved changes in ${dirty.join(", ")}.`, nextAction: "Save or revert those files, then try again." },
          retry,
        );
      }
      const current = await this.workspace.snapshot(paths);
      const normalizedFiles = files.map((file) => {
        if (file.kind !== "create") return file;
        const existing = current.find((snapshot) => snapshot.path === file.path);
        return existing?.exists ? { kind: "update" as const, path: file.path, baseHash: existing.contentHash, newContent: file.newContent } : file;
      });
      const acceptedPreviewPaths = new Set(
        plan.functions
          .filter((fn) => fn.status === "accepted")
          .flatMap((fn) => (fn.preview ?? []).filter((preview) => preview.content === normalizedFiles.find((file) => file.path === preview.path)?.newContent).map((preview) => preview.path)),
      );
      const issues = validateChanges(normalizedFiles, current, acceptedPreviewPaths);
      if (issues.length) {
        const stale = issues.every((i) => i.kind === "stale");
        return this.attention(
          operationId,
          {
            stage: stale ? "stale-source" : "invalid-output",
            message: issues.map((i) => i.message).join(" "),
            nextAction: stale ? "The code changed while it was being generated. Try again to generate against the current code." : "Try again.",
          },
          retry,
        );
      }

      // Compare with the code from before the feature, not with the accepted code waiting in the editor.
      const missing = (path: string): FileSnapshot => ({ path, exists: false, content: "", contentHash: contentHash("") });
      this.baselines = new Map(current.map((s) => [s.path, this.startFiles.get(s.path) ?? (s.exists ? s : missing(s.path))]));
      this.rememberOriginals(current);
      this.emitActivity(operationId, "status", `Writing ${paths.join(", ")}`);
      this.writing = true;
      let outcomes;
      try {
        outcomes = await this.workspace.apply(normalizedFiles);
      } finally {
        this.writing = false;
      }
      const failed = outcomes.filter((o) => !o.applied || !o.saved);
      const written = outcomes.filter((o) => o.applied);
      this.update({
        applied: written.map((o) => {
          const base = this.baselines.get(o.path);
          return { path: o.path, baseHash: base?.exists ? base.contentHash : null, appliedHash: o.appliedHash ?? "" };
        }),
      });
      if (failed.length) {
        // Never re-apply automatically after a partial write; the user decides what to keep.
        return this.attention(
          operationId,
          {
            stage: failed.some((o) => !o.applied) ? "apply" : "save",
            message: `Written: ${written.map((o) => o.path).join(", ") || "nothing"}. Failed: ${failed.map((o) => `${o.path} (${o.error ?? "not saved"})`).join(", ")}.`,
            nextAction: "Inspect those files, or press Reset to put every file back the way it was before this prompt.",
          },
          null,
        );
      }

      await this.runChecks(operationId);
      if (this.superseded(operationId)) return;
      await this.finishGraph(operationId);
    } catch (err) {
      if (this.superseded(operationId)) return;
      const cancelled = err instanceof AgentCancelledError;
      this.attention(
        operationId,
        {
          stage: cancelled ? "planning" : "invalid-output",
          message: cancelled ? "Implementation was cancelled before any file was written." : errorText(err),
          nextAction: "Try again to generate the code for the accepted plan.",
        },
        retry,
      );
    }
  }

  private async runChecks(operationId: string): Promise<void> {
    const checks = this.workspace.checkDefinitions();
    if (checks.length === 0) return;
    this.update({ phase: "checking" });
    const signal = this.abort?.signal ?? new AbortController().signal;
    const results: CheckResult[] = [];
    for (const check of checks) {
      if (this.superseded(operationId)) return;
      this.emitActivity(operationId, "status", `Running ${check.label}`);
      const startedAt = new Date().toISOString();
      const run = await this.workspace.runCheck(check, signal);
      this.resultCounter += 1;
      results.push({
        id: `r-${this.resultCounter}`,
        checkId: check.id,
        label: check.label,
        startedAt,
        finishedAt: new Date().toISOString(),
        exitCode: run.exitCode,
        output: run.output,
        status: run.status,
      });
      if (run.status === "cancelled") break;
    }
    if (!this.superseded(operationId)) this.update({ checks: results });
  }

  async rerunChecks(guard: Guard): Promise<void> {
    this.assertGuard(guard);
    this.requireIdle("rerun checks");
    const phase = this.state.phase;
    const operationId = this.begin({});
    await this.runChecks(operationId);
    if (!this.superseded(operationId)) this.update({ phase, operationId: null });
  }

  // ---------------------------------------------------------------- graph

  /** Builds the function graph for the current code without starting a feature. */
  async showGraph(guard: Guard): Promise<void> {
    this.assertGuard(guard);
    this.requireIdle("build the graph");
    const phase = this.state.phase;
    const operationId = this.begin({});
    try {
      this.emitActivity(operationId, "status", "Reading the code and tracing calls");
      await this.finishGraph(operationId, phase === "done" ? "done" : phase === "needsAttention" ? "idle" : phase);
    } catch (err) {
      if (!this.superseded(operationId)) {
        this.attention(operationId, { stage: "graph", message: errorText(err), nextAction: "Try again." }, () => this.showGraph(this.guard()));
      }
    }
  }

  /** Rebuilds the graph quietly after the user edits code, so links keep pointing at the right lines. */
  async noteSourceChanged(): Promise<void> {
    if (!this.state.graph || this.state.operationId || this.writing) return;
    const graph = this.decorate(await this.graphOf());
    if (!this.state.operationId) this.update({ graph: { ...graph, builtAt: new Date().toISOString() } });
  }

  private async finishGraph(operationId: string, finalPhase: Phase = "done"): Promise<void> {
    this.emitActivity(operationId, "status", "Building the function graph");
    const files = await this.sourceSnapshots();
    const raw = buildCodeGraph(files, { includeTests: true });
    let graph = this.decorate(raw);

    const missing = graph.nodes.filter((n) => !n.purpose && !n.planned).slice(0, MAX_DESCRIBED_NODES);
    if (missing.length) {
      try {
        const byPath = new Map(files.map((f) => [f.path, f.content.split("\n")]));
        const nodes = missing.map((n) => ({
          id: n.id,
          name: n.name,
          path: n.path,
          code: (byPath.get(n.path) ?? []).slice(n.startLine - 1, n.endLine).join("\n").slice(0, 4000),
        }));
        const described = await this.agent.describe({ nodes }, this.callOptions(operationId));
        if (this.superseded(operationId)) return;
        for (const [id, text] of Object.entries(described)) if (typeof text === "string" && text.trim()) this.descriptions[id] = text.trim();
        graph = this.decorate(raw);
      } catch (err) {
        if (err instanceof AgentCancelledError) throw err;
        // Descriptions are a nicety; the graph is still accurate without them.
      }
    }
    if (this.superseded(operationId)) return;
    this.update({ graph: { ...graph, builtAt: new Date().toISOString() }, phase: finalPhase, operationId: null });
  }

  private async graphOf(): Promise<Graph> {
    return buildCodeGraph(await this.sourceSnapshots(), { includeTests: true });
  }

  /** Statuses and purposes for the graph; before any code is written, the accepted plan is drawn on top of it. */
  private decorate(raw: Graph): Graph {
    const plan = this.state.plan;
    const graph = annotateGraph(raw, { baseline: this.baselineGraph, planned: plan?.functions, descriptions: this.descriptions });
    return plan && this.state.applied.length === 0 ? projectPlan(graph, plan.functions) : graph;
  }

  /** Keeps the Graph tab current while planning. A failure here never stops planning. */
  private async refreshPlannedGraph(operationId: string, files: FileSnapshot[]) {
    try {
      const graph = this.decorate(buildCodeGraph(files, { includeTests: true }));
      if (!this.superseded(operationId)) this.update({ graph: { ...graph, builtAt: new Date().toISOString() } });
    } catch {
      // The plan is still reviewable without a graph.
    }
  }

  // ---------------------------------------------------------------- lifecycle

  async retry(guard: Guard): Promise<void> {
    this.assertGuard(guard);
    if (this.state.phase !== "needsAttention" || !this.retryAction) throw new GuardError("There is nothing to try again.");
    const action = this.retryAction;
    this.retryAction = null;
    await action();
  }

  cancel(guard: { sessionId: string }) {
    this.assertGuard(guard);
    if (!this.state.operationId || this.writing) return; // a write in progress must finish and be reported
    this.abort?.abort();
    this.agent.cancel();
  }

  /** Discards session metadata only; source files are never touched, so Reset stays available afterwards. */
  reset() {
    this.abort?.abort();
    this.agent.cancel();
    void this.discardPendingPreview();
    this.startFiles.clear();
    this.baselines.clear();
    this.baselineGraph = null;
    this.retryAction = null;
    this.lastDecision = null;
    const fresh = emptyState(this.state.sessionId, this.state.workspaceId);
    this.state = { ...fresh, stateRevision: this.state.stateRevision + 1, resettable: this.resettablePaths() };
    this.events.onState(this.state);
  }

  /** Files the latest prompt left different from before it, saved or still unsaved in the editor. */
  async filesChangedByPrompt(): Promise<string[]> {
    return (await this.changedOriginals()).map((original) => original.path);
  }

  /**
   * Puts every file the latest prompt previewed or wrote back the way it was before the prompt (deleting files it
   * created and closing unsaved new ones), then clears the session. Files that cannot be put back stay resettable.
   */
  async resetFiles(guard: { sessionId: string; expectedRevision?: number }): Promise<void> {
    this.assertGuard(guard);
    this.requireIdle("reset files");
    const operationId = this.begin({});
    try {
      this.emitActivity(operationId, "status", "Putting files back the way they were before the prompt");
      await this.discardPendingPreview();
      // Every remembered file, not only the ones that look changed: an unsaved new file is invisible to snapshots.
      this.writing = true;
      let outcomes;
      try {
        outcomes = await this.workspace.restore([...this.originals.values()]);
      } finally {
        this.writing = false;
      }
      const failed = outcomes.filter((outcome) => !outcome.restored);
      const keep = new Set(failed.map((outcome) => outcome.path));
      for (const path of [...this.originals.keys()]) if (!keep.has(path)) this.originals.delete(path);
      if (failed.length) {
        this.update({ resettable: this.resettablePaths() });
        return this.attention(
          operationId,
          {
            stage: "apply",
            message: `Could not put back ${failed.map((o) => `${o.path} (${o.error ?? "unknown error"})`).join(", ")}.`,
            nextAction: "Close or save those files in the editor, then press Reset again.",
          },
          null,
        );
      }
      this.reset();
    } catch (err) {
      if (this.superseded(operationId)) return;
      this.attention(operationId, { stage: "apply", message: errorText(err), nextAction: "Press Reset to try again." }, null);
    }
  }

  // ---------------------------------------------------------------- helpers

  /** Takes the preview of an undecided proposal back out of the editor, so starting over leaves no unsaved files. */
  private async discardPendingPreview() {
    const pending = this.state.plan?.functions.find((f) => f.status === "proposed");
    if (!pending) return;
    try {
      await this.workspace.discardFunctionPreview(pending.id);
    } catch {
      // The preview is gone already or the user changed the file; either way there is nothing left to undo.
    }
  }

  /** Records each file's content the first time this prompt is about to change it; later snapshots never replace it. */
  private rememberOriginals(snapshots: FileSnapshot[]) {
    let added = false;
    for (const snapshot of snapshots) {
      if (this.originals.has(snapshot.path)) continue;
      this.originals.set(snapshot.path, snapshot);
      added = true;
    }
    if (added) this.update({ resettable: this.resettablePaths() });
  }

  private resettablePaths(): string[] {
    return [...this.originals.keys()].sort();
  }

  private async changedOriginals(): Promise<FileSnapshot[]> {
    const originals = [...this.originals.values()];
    const now = await this.workspace.snapshot(originals.map((original) => original.path));
    return originals.filter((original, i) => !sameFile(original, now[i]));
  }

  private async sourceSnapshots(): Promise<FileSnapshot[]> {
    const paths = await this.workspace.listSourceFiles();
    return (await this.workspace.snapshot(paths)).filter((s) => s.exists && s.content.length <= MAX_SOURCE_BYTES);
  }

  private requireIdle(action: string) {
    if (this.state.operationId || BUSY_PHASES.has(this.state.phase)) throw new GuardError(`Cannot ${action} while the agent is working.`);
  }

  private begin(patch: Partial<ApplicationState>): string {
    this.operationCounter += 1;
    const operationId = `op-${this.operationCounter}`;
    this.abort = new AbortController();
    this.retryAction = null;
    this.update({ ...patch, operationId, error: null });
    return operationId;
  }

  private callOptions(operationId: string): AgentCallOptions {
    return {
      operationId,
      signal: this.abort?.signal ?? new AbortController().signal,
      onActivity: (event) => this.emitActivity(operationId, event.kind, event.message),
    };
  }

  private superseded(operationId: string) {
    return this.state.operationId !== operationId;
  }

  private attention(operationId: string, error: RecoverableError, retry: (() => Promise<void>) | null) {
    if (this.superseded(operationId)) return;
    this.retryAction = retry;
    this.update({ phase: "needsAttention", operationId: null, error });
  }

  private guard(): Guard {
    return { sessionId: this.state.sessionId, expectedRevision: this.state.stateRevision };
  }

  private emitActivity(operationId: string, kind: ActivityEvent["kind"], message: string) {
    if (this.state.operationId === operationId) this.events.onActivity({ operationId, kind, message, at: new Date().toISOString() });
  }

  private update(patch: Partial<ApplicationState>) {
    this.state = { ...this.state, ...patch, stateRevision: this.state.stateRevision + 1 };
    this.events.onState(this.state);
  }
}

/** Source the agent reads, smallest files first until the budget is spent. */
function contextOf(files: FileSnapshot[]): FileSnapshot[] {
  const picked: FileSnapshot[] = [];
  let bytes = 0;
  for (const file of [...files].sort((a, b) => a.content.length - b.content.length)) {
    if (bytes + file.content.length > MAX_CONTEXT_BYTES) break;
    bytes += file.content.length;
    picked.push(file);
  }
  return picked.sort((a, b) => a.path.localeCompare(b.path));
}

function sameFile(a: FileSnapshot, b: FileSnapshot | undefined): boolean {
  return !!b && a.exists === b.exists && (!a.exists || a.content === b.content);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function issueText(issues: { path: (string | number)[]; message: string }[]): string {
  return issues
    .slice(0, 5)
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
    .join("; ");
}
