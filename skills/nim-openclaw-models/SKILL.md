---
name: nim-openclaw-models
description: Generate strict OpenClaw "models" JSON blocks from NVIDIA NIM availability test results, NIM monitor status JSON, or user-pasted reachable model lists. Use when the user asks to rank NIM models for OpenClaw, export OpenClaw model config, remove specific NIM models, validate against NVIDIA Build model cards, or keep only models proven reachable by the local NIM monitor.
---

# NIM OpenClaw Models

## Core Rules

- Respond to the user in Chinese by default.
- Preserve exact model IDs. Do not normalize, alias, shorten, or invent IDs.
- Never add a model that is not present in the provided reachable list, local monitor status, or a verified NVIDIA Build model card.
- If the user says some models are unwanted, removed, or "bu yao", delete them and do not replace them unless the user explicitly asks to refill.
- If the user requests OpenClaw-ready output, format as:

```json
"models": [
  { "id": "publisher/model-id", "name": "model-id or short label" }
]
```

- If strict validation is requested, verify model-card URLs under `https://build.nvidia.com/<id>/modelcard` before including uncertain IDs. Treat missing/unavailable model-card pages as exclusion unless the user overrides.

## Ranking Policy

Rank for OpenClaw agent use, not only latency:

1. Prefer strong general, coding, tool-use, and reasoning models.
2. Prefer models that returned clean probe replies and have acceptable latency.
3. Exclude specialized non-chat models by default: `guard`, `safety`, `pii`, `translate`, `rerank`, `embed`, `embedding`, `parse`, `reward`, `asr`, `tts`, `vision-only`, `vl` unless the user explicitly wants those.
4. De-prioritize models that expose chain-of-thought or verbose reasoning during a PONG probe unless the user wants thinking models.
5. For ties, prefer larger/recent model families, then lower latency.

## Workflow

1. Gather source models from the user-pasted results or local NIM monitor status at `http://127.0.0.1:3099/api/status`.
2. Keep only `ok: true` models unless the user explicitly asks to include failed/skipped models.
3. Apply user removals exactly.
4. Apply the ranking policy.
5. Output the requested JSON snippet. If the user wants a file, write it to the requested path or the current project.

## Helper Script

Use `scripts/generate_openclaw_models.py` when a machine-readable monitor status JSON is available.

Examples:

```powershell
python scripts/generate_openclaw_models.py --status-url http://127.0.0.1:3099/api/status --drop mistralai/mistral-medium-3.5-128b --limit 20
```

```powershell
python scripts/generate_openclaw_models.py --status-json D:\CodexProj\NVIDIANIM\status.json --no-limit
```

The script only ranks models that are actually present in the status data.
