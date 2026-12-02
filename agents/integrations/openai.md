# OpenAI integration

## Status

The user chose an OpenAI model as the coding engine on Dec 1, replacing Factory Droid SDK (see [the decision record](../decisions.md)). The adapter is implemented in `src/agent/openAiAdapter.ts` and covered by unit tests with a stubbed HTTP layer. **It has not yet been run against the live API**: no key was available in the session that wrote it. Treat the first authenticated run as the smoke test below, not as a formality.

## How it works

Each of the four adapter calls (`planNext`, `answerQuestion`, `implement`, `describe`) is one stateless HTTPS request to the Chat Completions endpoint, sent with `fetch` from the extension host. There is no SDK dependency, no subprocess, and no session to keep alive.

| Concern | Approach |
| --- | --- |
| Read-only operation | The request defines no tools. The model sees only the source the controller passes in and returns data, so it has no way to change the workspace. The proposal-only gate that Factory Droid needed is satisfied by construction |
| Output shape | `response_format` with a strict JSON Schema per call. Strict mode requires every property to be listed as required, so fields that are optional in the application schema are nullable or empty lists in the request schema and dropped afterwards. The controller still validates everything with Zod |
| Proposal ids | Assigned by the adapter (`fn-1`, `fn-2`, ...), with `replacesId` set after a rejection. The model is not asked to invent or remember ids |
| Evidence line ranges | Planning source is sent with line numbers. When a quote appears verbatim in the cited file, the adapter sets its line range from where the text really is; a quote found nowhere is passed on unchanged and the controller marks it unverified |
| File changes | The model returns `{ path, content }` for each file. The adapter turns these into `create` or `update` changes, taking `baseHash` from the snapshot the model was shown, and drops files returned unchanged |
| Proposal previews | Each proposal includes the full content of the files it creates or changes; the controller shows it in the editor and keeps accepted code there unsaved. A new file accepted during planning is not on disk and so is missing from the controller's snapshots; the adapter adds its latest accepted preview to the source it shows the model |
| Saving accepted code | At implementation the adapter returns every file with accepted code, using the model's version when it returned one and the accepted code otherwise, so all of it is saved in the single write |
| Cancellation | Each request has its own abort controller, tied to the controller's operation signal |
| Activity | One status line per call naming the model. Replies are not streamed |

## Configuration

- `fnthom.useFakeAgent` (default `true`): turn off to use the model.
- `fnthom.modelId` (default `gpt-6.2-astra`): any Chat Completions model the account can use that supports structured outputs. The default was taken from OpenAI's models page on Dec 1 and is not otherwise verified; a model the account cannot use produces an error that names this setting.
- The key: **Fnthom: Set OpenAI API Key** stores it in VS Code secret storage; otherwise `OPENAI_API_KEY` is read from the environment. It is sent only in the `Authorization` header to `api.openai.com` and never reaches the webview, logs, or files.
- The agent is built once at activation. Changing the key, the model, or the fake-agent switch offers a window reload.

## What leaves the machine

Planning, follow-up and implementation requests include the feature request, the plan so far, and up to 512 KiB of the workspace's TypeScript and JavaScript source (smallest files first; see `contextOf` in `src/agent/controller.ts`). Description requests include the code of up to 60 functions. Do not point the extension at a repository whose source may not be sent to OpenAI.

## Known limits

- Every proposal repeats the full content of the files it touches, which is the main output cost of planning and is unmeasured.
- The whole source context is resent on every call. That is simple and stateless but costs input tokens on each planning turn; prompt caching on OpenAI's side may reduce the price, which is unmeasured.
- Context is chosen by file size, not relevance, so large central files can be left out of bigger projects.
- Replies are not streamed, so a long implementation call shows one status line until it finishes.
- Parameters that some reasoning models reject (such as `temperature`) are deliberately not sent.

## First live smoke test

1. Set the key, turn off `fnthom.useFakeAgent`, reload, and open `demo/app`.
2. Request the caching feature. Expect a first proposal with a sensible signature, its code shown unsaved in the editor, and at least one verified evidence excerpt.
3. Reject it with a reason. Expect a different design, a rework note, and changed upcoming functions.
4. Ask a follow-up question. Expect an answer and an unchanged plan.
5. Accept through to the end. Expect the files to be written once, the demo's tests to run, and new and changed functions marked in the graph.
6. Cancel during a planning call, then try again. Expect planning to continue from the last decision.
7. Run `git status` in `demo/app` before step 5 to confirm planning saved nothing to disk.

Record the result in the decision record, including the model used.

References: [Structured outputs guide](https://developers.openai.com/api/docs/guides/structured-outputs), [Create chat completion](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/), [Models](https://developers.openai.com/api/docs/models).
