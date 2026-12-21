# Codex CLI macOS ENOENT fix

Notes from troubleshooting a Codex CLI install on Apple Silicon macOS.

## Issue

Running `codex` failed because the npm launcher could not find its bundled native executable:

```text
Error: spawn /opt/homebrew/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/codex/codex ENOENT
```

The global npm package was `@openai/codex@0.114.0`; the expected native executable was absent.

## Fix

Reinstall the global package and verify the CLI:

```sh
npm install -g @openai/codex@latest
codex --version
```

The reported version after reinstall was `codex-cli 0.179.0`.
