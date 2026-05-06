# NVIDIANIM

NVIDIA NIM model accessibility monitor.

## What It Does

- Monitors NVIDIA NIM or other OpenAI-compatible model endpoints.
- Runs lightweight chat-completion probes against configured model IDs.
- Records availability, latency, response text, status codes, and failure hints.
- Exports a strict OpenClaw `models` config from models that actually passed local checks.

## Run

```powershell
npm start
```

Open:

```text
http://127.0.0.1:3099
```

## Scope

The first version targets NVIDIA NIM and other OpenAI-compatible endpoints:

- `GET /v1/models`
- `POST /v1/chat/completions`

The monitor sends a configured probe prompt, records the full response, latency, status, and errors, then notifies on failures and recovery.

## OpenClaw Export

The current strict OpenClaw model export is in:

```text
openclaw-nim-top20.json
```

It is generated from reachable NIM check results and only keeps exact model IDs that match NVIDIA Build model cards.

## Codex Skill

The project-specific Codex skill used to generate the OpenClaw export is versioned in:

```text
skills/nim-openclaw-models/
```

Keep this skill in sync when changing model-selection rules, ranking policy, or the export script.

## Local Config

Runtime configuration lives under `data/` and is intentionally ignored by Git because it can contain API keys.
