# Dynamic Harness Lab

Dynamic Harness Lab is a local agent workbench. It sends a task to a real language model, lets that model call sandbox tools, and applies runtime policy in the server between model decisions and tool execution.

## Start the app

1. Copy `.env.example` to `.env`.
2. Add an API key to `OPENAI_API_KEY` (or use the Ollama settings below).
3. In this folder, run `npm start`.
4. Open <http://127.0.0.1:4173>.

The app runs on Node.js 20 or newer and has no package install step. The API key stays in the local server process and is not sent to the browser. Calls to a hosted model use that provider's API and may incur charges.

## Use Ollama

Install and start Ollama, then download a model that supports tool calling. In `.env`, set:

```env
API_KEY=ollama
MODEL=your-tool-capable-model
BASE_URL=http://127.0.0.1:11434/v1
```

Ollama's OpenAI-compatible API supports function calling; available support depends on the model you choose. See [Ollama OpenAI compatibility](https://docs.ollama.com/api/openai-compatibility) and [tool calling](https://docs.ollama.com/capabilities/tool-calling).

## What works live

- Enter a task and run the model in an iterative tool-calling loop.
- Change the purchase cap, approval policy, verification behavior, or context while the run is active. Updates reach the server immediately and apply at the next model or tool decision.
- Require and grant approval before the sandbox booking tool executes.
- Inspect a live execution trace as model and tool events arrive.
- Cancel a run and start another one.

The built-in tools search a small in-memory sample flight catalog and create sandbox booking records. They do not query airlines or make purchases. Bookings disappear when the local server restarts.

## Runtime boundary

This is an educational local product, not a deployed multi-user service. The server binds to `127.0.0.1`; it does not include user accounts, durable storage, external integrations, or production authentication. The API key is read from `.env` or the server environment, never from frontend code.

In this project, **dynamic harnessing** means changing the runtime environment around an agent while its task continues. An agent harness manages the model's tools, context, state, execution loop, and controls; see [Google Cloud's agent harness overview](https://cloud.google.com/discover/agent-harness) and [Microsoft Learn's harness concepts](https://learn.microsoft.com/en-us/agent-framework/concepts/harness).

The OpenAI default is `gpt-6-luna` with Chat Completions function calling set to `reasoning_effort: none`; both model and endpoint can be changed in `.env`. See the [current model reference](https://developers.openai.com/api/docs/models/gpt-6-luna).
