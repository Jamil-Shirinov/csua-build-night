# Working stack

The initial advice proposed a direct Claude SDK integration, and a later discussion recommended Factory Droid SDK. On Dec 1 the user chose an OpenAI model instead, and the Droid adapter and SDK dependency were removed. Keep one model path plus the fake agent; do not add a second provider by default.

| Layer | Working choice | Rationale |
| --- | --- | --- |
| Editor integration | VS Code extension, TypeScript | Native files, navigation, diffs, decorations, and edits |
| Interface | React + Vite in a webview | Custom graph and explanation UI |
| Architecture graph | React Flow | Interactive nodes, edges, selection, and states |
| Coding engine | OpenAI Chat Completions over `fetch`, strict JSON Schema output | The user has a key; no SDK, CLI, or subprocess to install, and a model without tools cannot change the workspace |
| Product orchestration | Small TypeScript state machine | Explicit conceptual-step boundaries |
| Schema validation | Zod | Validate agent outputs and UI messages |
| Persistence | Local JSON and Markdown | Session state plus exportable architecture reference |
| Verification | Target repository tests and type checks | Evidence for the generated behavior |
| Distribution | `@vscode/vsce` | Installable VSIX for teammates and judges |

The adapter needs a global `fetch`, which the extension host has had since Node 18. Request schemas are written by hand as JSON Schema because strict structured output accepts only a subset of it; Zod still validates every reply.

## Boundaries

- Call the model from the extension host, not from the webview.
- Keep API credentials in VS Code secret storage; send them only to the model API, without exposing them to UI messages, logs, or repository files.
- Prefer a local desktop extension for the MVP. Checks run as Node subprocesses, so browser-hosted VS Code is not supported; remote workspace behavior requires separate validation.
- Use the native editor for reviewing code. Use the webview for the map and learning experience.

## Deferred infrastructure

The MVP does not need a separate backend, database service, vector database, authentication service, or general-purpose agent framework. Start with selected files, project configuration, file discovery, relevant imports, and targeted reads. Expand context as needed.

Multi-provider support, sophisticated repository indexing, collaboration, and hosted execution should wait until the core workflow works.
