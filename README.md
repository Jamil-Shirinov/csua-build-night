# Fnthom

A CalHacks project that helps developers understand AI-generated code through an interactive architecture map and conceptual implementation steps.

Working stack: VS Code extension, TypeScript, React, React Flow, and an OpenAI model as the coding agent.

## Project structure

```text
.
├── AGENTS.md              # Entry point for coding agents
├── agents/                # Product and technical context; Markdown only
├── src/                   # VS Code extension host
│   ├── agent/             # Agent adapters (OpenAI, fake) and session controller
│   ├── workspace/         # Context, diffs, edits, navigation, and checks
│   └── shared/            # Host/webview message contracts and domain schemas
├── webview/
│   └── src/               # React UI and VS Code messaging bridge
│       └── components/    # Architecture graph and step explanation interface
├── demo/                  # Small target app and demo walkthrough
└── tests/                 # Focused integration and behavior tests
```

How it works: describe a feature, and the agent proposes it one function at a time. Inspect source references, accept or rework each function, or ask a follow-up question without changing the plan. The extension checks that quoted references match the planning context, but treats them as context rather than proof. Accepted functions appear in the graph as planned nodes. Once planning is complete, the extension writes the code, runs the project's tests, and shows how functions connect. Click a function to see its purpose and jump to its highlighted code. The scripted fake agent knows the caching demo in `demo/app`; an OpenAI model can be used on any TypeScript or JavaScript project once a key is set (see [the OpenAI integration notes](agents/integrations/openai.md)).

## Try it in VS Code

You need VS Code 1.90 or later and Node.js 20 or later.

```bash
npm install && npm run package          # writes fnthom-0.3.2.vsix
code --install-extension fnthom-0.3.2.vsix
cd demo/app && npm install              # the demo's tests are the check the extension runs
code .
```

Then run **Fnthom: Open Panel** from the Command Palette and follow [the walkthrough](demo/walkthrough.md). The extension edits files in `demo/app`; run `npm run demo:reset` from the repository root to start over.

## Develop

```bash
npm install
npm run build        # host bundle to dist/, webview to webview/dist/
npm test             # Vitest: controller, function graph, fake agent, protocol
npm run typecheck
npm run check:offline # full local reliability check: tests + build
npm run dev:webview  # the UI in a browser with the scripted agent, no VS Code needed (add ?large for a big graph)
npm run preview:fixture  # regenerate the graphs the browser preview shows
npm run build:site   # a local demo website in site/ (open site/index.html, no server needed)
npm run package      # builds, then writes an installable .vsix
```

### Using an OpenAI model

The extension works without any key because the scripted fake agent is the default. To use a real model:

1. Run **Fnthom: Set OpenAI API Key** from the Command Palette. The key goes into VS Code secret storage. Alternatively, set `OPENAI_API_KEY` in the shell that starts VS Code.
2. Turn off the `fnthom.useFakeAgent` setting.
3. Optionally set `fnthom.modelId` to a model your account can use.
4. Reload the window.

The model is sent the feature request and the workspace's TypeScript and JavaScript source (up to 512 KiB). It has no tools: it returns a plan and file contents, and the extension validates and writes them. This path has unit tests but has not yet been run against the live API; see [the OpenAI integration notes](agents/integrations/openai.md).

Press F5 in VS Code to open an Extension Development Host on `demo/app`, then run **Fnthom: Open Panel** from the Command Palette. The fake agent is on by default (`fnthom.useFakeAgent`).

## Start here

- Agents and teammates: read [AGENTS.md](AGENTS.md), then [the documentation index](agents/README.md).
- Build order and demo acceptance: [MVP roadmap](agents/mvp.md).
- Application code contract: [implementation specification](agents/implementation/application-spec.md).
- Architecture and boundaries: [architecture](agents/architecture.md).
- Unresolved choices: [decision record](agents/decisions.md).

Keep generated output, credentials, and runtime session data out of source control. The planned output locations are `dist/` for the extension bundle and `webview/dist/` for UI assets.
