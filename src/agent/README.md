# Agent adapter and session controller

- `adapter.ts`: the application-owned agent interface (`planNext`, `answerQuestion`, `implement`, `describe`). Both adapters below implement it.
- `openAiAdapter.ts`: the model-backed agent. One stateless Chat Completions request per call, with no tools and a strict JSON Schema for the reply.
- `evidence.ts`: checks proposal source excerpts against the exact planning context; a text match does not validate the proposal's rationale.
- `fakeAdapter.ts` and `fakeScenario.ts`: the deterministic agent for the demo and tests. Each of the five caching functions has two designs; rejecting one switches to the other and rewrites the remaining plan.
- `controller.ts`: the authoritative state machine. It runs the planning loop, records decisions, implements the accepted plan, runs checks, and builds the graph.

Agent calls never mutate the repository; the controller validates generated changes and applies them through the workspace port. Keep editor operations and rendering out of this folder. See [OpenAI integration](../../agents/integrations/openai.md) and [the specification](../../agents/implementation/application-spec.md).
