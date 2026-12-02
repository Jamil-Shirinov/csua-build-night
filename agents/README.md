# Fnthom: shared context

This documentation makes the hackathon idea usable by teammates and their coding agents without requiring the original conversation or the file in the author's Downloads directory.

## Read by task

| Document | Purpose |
| --- | --- |
| [Product](product.md) | Problem, interaction design, differentiation, examples, and pitch |
| [Architecture](architecture.md) | System boundaries, the planning loop, edit safety, and how the function graph is grounded in source |
| [Stack](stack.md) | Working technology choices and deliberately deferred infrastructure |
| [Application specification](implementation/application-spec.md) | MVP implementation contract, schemas, state machine, module boundaries, and acceptance criteria |
| [OpenAI integration](integrations/openai.md) | How the model is called, what is sent, configuration, limits, and the first live smoke test |
| [Droid integration (superseded)](integrations/factory-droid.md) | The earlier Factory Droid SDK plan, kept for reference |
| [VS Code extension](implementation/vscode-extension.md) | Extension setup, UI, APIs, edit handling, and packaging |
| [VS Code fork](implementation/vscode-fork.md) | Alternative path and when it would be justified |
| [MVP roadmap](mvp.md) | Priorities, demo, build sequence, and verification |
| [Decisions and open questions](decisions.md) | What is agreed, recommended, or unresolved |
| [Sources](sources.md) | Original concept provenance and official technical references |

## How to collaborate through an agent

Ask your agent to read `AGENTS.md` and this index, then give it a concrete task. Examples:

- "Read the product and architecture documents; critique the proposed comprehension workflow."
- "Read the OpenAI integration document; run its smoke test and record the result."
- "Implement the first milestone in the MVP roadmap and update the decisions document with any tradeoffs."
- "Review whether graph source references remain accurate after manual code changes."

These are suggested prompts, not standing authorization to implement anything.

## Status and scope

The MVP is implemented with a scripted fake agent: planning one function at a time with Accept/Rework, read-only follow-up questions and source evidence references, implementation, checks, the function graph with pop-ups and highlighted navigation, export, and VSIX packaging. On Dec 1 the user chose an OpenAI model as the coding engine; its adapter replaces the Factory Droid one and is unit-tested but not yet run against the live API. The interaction model changed on Oct 24 at the user's direction; see [the decision record](decisions.md).

The original concept supplied by the user is summarized in [product.md](product.md). Technical recommendations from the discussion are recorded separately. External product comparisons are positioning hypotheses rather than a current competitive audit.

## Next step: the first live run

1. Run the smoke test in [openai.md](integrations/openai.md) with a real key and record the result in the decision record.
2. Keep the fake-agent path a reliable, fully tested fallback; it stays the default.
3. Validate offline checks through `npm run check:offline` before each demo handoff.
