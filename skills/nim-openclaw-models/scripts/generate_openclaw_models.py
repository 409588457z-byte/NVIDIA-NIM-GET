#!/usr/bin/env python3
import argparse
import json
import re
import sys
import urllib.request


DEFAULT_EXCLUDE = re.compile(
    r"(guard|safety|pii|translate|rerank|embed|embedding|parse|reward|asr|tts|vision-only|vl)",
    re.I,
)

PREFERRED_ORDER = [
    "z-ai/glm-5.1",
    "qwen/qwen3-coder-480b-a35b-instruct",
    "mistralai/mistral-large-3-675b-instruct-2512",
    "qwen/qwen3.5-397b-a17b",
    "moonshotai/kimi-k2.6",
    "moonshotai/kimi-k2-instruct",
    "deepseek-ai/deepseek-v4-pro",
    "meta/llama-3.1-405b-instruct",
    "nvidia/nemotron-3-super-120b-a12b",
    "mistralai/mistral-nemotron",
    "mistralai/devstral-2-123b-instruct-2512",
    "qwen/qwen3-next-80b-a3b-instruct",
    "stockmark/stockmark-2-100b-instruct",
    "meta/llama-3.3-70b-instruct",
]


def load_status(args):
    if args.status_json:
        with open(args.status_json, "r", encoding="utf-8") as f:
            return json.load(f)
    with urllib.request.urlopen(args.status_url, timeout=args.timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def short_name(model_id):
    return model_id.split("/", 1)[-1]


def rank_key(item):
    model_id = item["model"]
    preferred = PREFERRED_ORDER.index(model_id) if model_id in PREFERRED_ORDER else 10_000
    latency = item.get("latencyMs") if isinstance(item.get("latencyMs"), (int, float)) else 999_999
    return (preferred, latency, model_id)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--status-url", default="http://127.0.0.1:3099/api/status")
    parser.add_argument("--status-json")
    parser.add_argument("--drop", action="append", default=[], help="Exact model id to remove; repeatable.")
    parser.add_argument("--limit", type=int, default=20)
    parser.add_argument("--no-limit", action="store_true")
    parser.add_argument("--include-specialized", action="store_true")
    parser.add_argument("--timeout", type=float, default=10)
    args = parser.parse_args()

    status = load_status(args)
    drops = set(args.drop)
    rows = []
    seen = set()

    for result in status.get("results", []):
        model_id = result.get("model")
        if not model_id or model_id in seen:
            continue
        seen.add(model_id)
        if not result.get("ok") or result.get("skipped"):
            continue
        if model_id in drops:
            continue
        if not args.include_specialized and DEFAULT_EXCLUDE.search(model_id):
            continue
        rows.append(result)

    rows.sort(key=rank_key)
    if not args.no_limit:
        rows = rows[: args.limit]

    output = {
        "models": [{"id": item["model"], "name": short_name(item["model"])} for item in rows]
    }
    print(json.dumps(output, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        sys.exit(1)
