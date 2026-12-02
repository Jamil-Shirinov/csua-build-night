# Decisions and open questions

## Status vocabulary

- **User request:** explicitly requested in the conversation.
- **Working recommendation:** proposed direction suitable for implementation planning; change when evidence warrants it.
- **Open:** not settled or validated.

## Current record

| Topic | Status | Direction and reason |
| --- | --- | --- |
| Shared agent-readable context | User request | Root `AGENTS.md` points to a Markdown-only `agents/` tree |
| Project folder scaffold | User request; created | Extension host under `src/`, React under `webview/src/`, plus `demo/` and `tests/`; directory README files define ownership |
| Package organization | Working recommendation | One root package initially; shared contracts in `src/shared/` avoid weekend monorepo overhead |
| Application specification | User request; drafted | [Implementation contract](implementation/application-spec.md) defines proposed MVP behavior and acceptance criteria; integration remains unvalidated |
| Product purpose | User-provided concept | Improve developer comprehension while an agent generates code |
| Main interaction | User direction (Oct 24) | Plan one function at a time with Accept/Reject; a rejection makes the agent rework the remaining plan; implement everything after planning; then show a function graph from the actual code, where clicking a node shows its purpose and highlights its code. Replaces the earlier concept map with one applied step at a time, which the user found was not the intended concept after testing it |
| Editor platform | Working recommendation | VS Code extension; no core-editor requirement identified |
| Coding engine | User decision (Dec 1); implemented, not yet run live | An OpenAI model, called over HTTPS with strict structured output, replaces Factory Droid SDK because the user has an OpenAI key and Factory access never arrived. The Droid adapter, its tests and the SDK dependency were removed; `fnthom.droidExecutablePath` is gone and `fnthom.modelId` now names an OpenAI model. See [openai.md](integrations/openai.md) |
| UI stack | Working recommendation | TypeScript, React, Vite, React Flow |
| Edit ownership | Working recommendation | The model proposes; the extension validates, previews, and applies. The OpenAI adapter gives the model no tools, so it cannot write to the workspace |
| Proposal previews with the OpenAI adapter | Working recommendation (Dec 1) | Each proposal carries the full content of the files it touches, so accepted code can wait unsaved in the editor as the row below describes. This costs output tokens on every planning turn (unmeasured). New files accepted during planning are not on disk, so the adapter shows the model their accepted previews alongside the source, and at implementation it returns every accepted file so that it is saved even if the model left it as it was |
| Infrastructure | Working recommendation | Local-first MVP without a separate backend or database service |
| Decision size | Working recommendation | One decision per function or module, so planning stays fast and each decision is meaningful |
| Function graph | Working recommendation; implemented | Built from source with the TypeScript compiler API: functions, methods, Express routes and entry modules; direct calls, calls through an interface (dashed, linked to every function returning that interface), and route registrations. New/changed is found by comparing declaration hashes with the pre-implementation graph. Limited to TypeScript and JavaScript |
| Accepted code during planning | User direction (Dec 1); implemented | Accepting a function leaves its code in the target file's editor buffer as an unsaved change (a new file's code is kept as a draft inside the extension); rejecting it restores the earlier text. No editor tab opens on its own during planning or implementation (user direction, Dec 1): a file opens only when the user clicks a function's name (or a graph node), and a new file's draft then shows as an unsaved editor bound to its path. Nothing is saved, committed or pushed until implementation, which writes and saves everything at once so the checks run on the new code. Replaces saving each accepted preview to disk, which also made the result compare against already-changed code. The "before" for diffs and new/changed marking is now captured when the feature starts. Known limit: unsaved accepted code from an abandoned plan stays in the editor after Start over |
| Proposal follow-up questions | User direction (Oct 24); implemented | Ask beside Accept/Rework; the agent answers using the active proposal and repository context without revising the proposal or plan. Follow-up exchanges stay in in-memory session state and are scoped to their proposal |
| Proposal evidence trail | User direction (Oct 24); implemented | Optional source excerpts cite workspace-relative paths and line ranges with a rationale. The extension checks exact quote text against planning context; the UI makes the excerpt clickable and clearly says this context is not proof |
| Verification presentation | Working recommendation | Check results are shown beside the graph with their output; they are not presented as proof of every edge. The earlier per-claim invariant badges were dropped with the concept map |
| Publishing | Open | Local VSIX is enough for a demo; no publication requested |
| Demo fixture | User decision (Oct 24) | API caching on a small weather endpoint in `demo/app/`; clearest hit/miss data flow and a simple schema invariant |
| Fixture stack | User decision (Oct 24) | TypeScript + Express + Vitest, so the team uses one toolchain; a Zod response schema backs the "cached and uncached responses share a schema" invariant |
| Build tooling | Working recommendation; implemented in MVP step 1 | esbuild bundles the host to `dist/`, Vite bundles the webview to `webview/dist/`, Vitest runs `tests/`; exact versions pinned in `package.json` |
| Agent during development | Working recommendation; implemented in MVP step 1 | A deterministic fake adapter (`src/agent/fakeAdapter.ts`) serves the caching fixture until the OpenAI adapter passes its first live smoke test; the `fnthom.useFakeAgent` setting defaults to true |
| Step loop | Superseded (Oct 24) | The propose → preview → apply → check loop per step was replaced by planning first and implementing once; its edit validation, check runner and VS Code edit handling were kept |
| Reset after a prompt | User direction (Dec 1); implemented | A Reset button puts every file the latest prompt previewed or wrote back to its pre-prompt content and deletes files it created, after a modal confirmation. Originals are recorded the first time the prompt touches each file, so a half-finished or failed implementation can be undone in one step. Only the latest prompt is undoable; starting a new one makes earlier changes permanent |
| Testing without VS Code | Working recommendation | VS Code cannot be downloaded in the cloud build sandbox, so the full loop is covered by Vitest on a copy of `demo/app` and by a stubbed-API smoke run of the bundled extension; real-editor testing happens on a teammate's machine from the `.vsix` |

## Questions to resolve before or during implementation

1. Resolved: caching in `demo/app/`, TypeScript + Express + Vitest (see the record above).
2. Which OpenAI model should be the default, and what is the budget? The current default (`gpt-6.2-astra`) came from the models page and is unverified.
3. Resolved by the engine change: there is no SDK or CLI to pin, and proposal-only operation follows from giving the model no tools.
4. Validate the specification's proposed full-content edit schema and separate step-dependency/data-flow graphs during implementation.
5. MVP default: failed checks do not block the graph; applied code is kept and checks can be rerun. Partial writes are reported and never replayed.
6. MVP default: graph nodes are re-resolved from source on every save, instead of storing line ranges.
7. Open: should the developer be able to edit a proposal directly instead of only accepting or rejecting?
8. MVP default: state is in memory only; a save dialog writes Markdown exports. Persistence across reloads is deferred.
9. MVP default: desktop/local only, one selected workspace root; remote/browser execution deferred.
10. What simple user evaluation will demonstrate improved understanding?

## Updating this record

When a choice changes, record the concrete reason and update the corresponding design document. Distinguish a tested integration from a documentation-based expectation. Do not silently turn recommendations into user requirements.
