# Dynamic Harness Lab

Dynamic Harness Lab is a local workbench for building an agent and changing the conditions around it while it works. Define its identity and mission, give it capabilities, then hot-swap the harness and watch the agent re-plan on its next decision. Use a configured model or try the built-in local demo without an API key.

## Start the app

1. To use a hosted or local model, copy `.env.example` to `.env` and configure the endpoint. The local demo needs no `.env` file or API key.
2. Run `npm start` in this folder.
3. Open <http://127.0.0.1:4173> and choose **Try local demo** or **Start live agent**.

The app runs on Node.js 20 or newer and has no package install step. The API key stays in the local server process and is not sent to the browser. Calls to a hosted model use that provider's API and may incur charges.

## Design an agent

- Name the agent and write its definition: its role, style, and priorities.
- Give it a mission to complete.
- Start with one of the product brief, launch plan, or support themes mission presets.
- Choose its current capabilities: search sample workspace notes, create a sandbox artifact, and create a simulated team update.
- Start the run and edit the harness while the model is working.

The local demo uses a deterministic scripted run and the same sandbox tools, approval gate, verification, decision budget, and capability controls. It pauses between decisions so you can change the harness while it runs. It does not call a model endpoint. A live agent run requires a configured model endpoint.

## What changes live

- **Capabilities:** add or remove tools. The next model call receives the new tool set; a tool removed while a call is in flight is blocked before execution.
- **Action gate:** let sandbox actions proceed or pause for human approval.
- **Decision budget:** change how many model decisions the run can make.
- **Verification:** check each created sandbox record after the action.
- **Live context:** inject new facts, priorities, or constraints into the next model call. The latest update takes priority over earlier context.
- **Behavior versions:** compare the agent’s starting behavior with its current behavior after a major harness change. The comparison explains how capability, approval, verification, decision budget, and context changes affect the agent.

The execution trace shows decisions, tool calls, harness updates, approval gates, and verification results as they happen. The behavior comparison keeps the starting setup as **Version 1** and describes the latest materially changed behavior as **Version 2**. Small decision budget adjustments are omitted. Created artifacts and simulated team updates appear under **Sandbox outputs** and can be exported as JSON.

### Read behavior versions

Version 1 is captured when a run starts. Version 2 summarizes the current behavior after major harness changes. The comparison calls out capability changes, action approval, verification, changed live context, and decision budget changes of two or more steps. A one-step budget adjustment is left out.

For example:

- **Version 1:** Can search workspace notes, create a sandbox brief, and create a simulated team update. Actions proceed without approval and records are verified.
- **Version 2:** The team update capability is removed and sandbox actions require approval. The agent can still create a verified brief, but it must pause for approval and cannot post the update.

The Version 2 summary reflects the latest harness applied during that run. Its impact notes explain how the major changes affect the agent’s available actions and next decisions.

## Sandbox boundary

Workspace search uses three built-in sample notes. Artifact creation and team updates only write to in-memory local sandbox records. They do not contact external services or send messages. Records disappear when the server restarts. The server binds to `127.0.0.1`; this is an educational local product without accounts, durable storage, or production authentication.

## Use Ollama

Install and start Ollama, then download a model that supports tool calling. In `.env`, set:

```env
API_KEY=ollama
MODEL=your-tool-capable-model
BASE_URL=http://127.0.0.1:11434/v1
```

Ollama's OpenAI-compatible API supports function calling; available support depends on the model you choose. See [Ollama OpenAI compatibility](https://docs.ollama.com/api/openai-compatibility) and [tool calling](https://docs.ollama.com/capabilities/tool-calling).
