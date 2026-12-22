# Antigravity (`antigravity`)

## Where the data lives

Google Antigravity (desktop app and `agy` CLI) stores conversation logs and metadata under:

- `~/.gemini/antigravity`
- `~/.gemini/antigravity-cli`

Override with `ANTIGRAVITY_HOME` (or `AGY_HOME`), or pass `--path antigravity=<dir>` to the CLI.

Inside each root:

- `brain/<conversation-id>/.system_generated/logs/transcript.jsonl` — compact append-only JSONL transcript of conversation steps (falls back to `transcript_full.jsonl` when `transcript.jsonl` is absent)
- `conversation_summaries.db` — optional SQLite database indexing conversation titles, workspace URIs, and parent/subagent relationships

## Token accounting

Each `PLANNER_RESPONSE` step in `transcript.jsonl` records:

- `model`: model identifier (e.g. `gemini-4-neon-medium`, `gemini-4-carbon-high`, `gemini-4-hydrogen-low`)
- `input_tokens`: uncached prompt tokens (already disjoint from `cache_read_tokens`)
- `cache_read_tokens`: cached prompt tokens
- `output_tokens`: output tokens including thinking/reasoning tokens
- `tool_calls`: array of tool calls (only `name` is counted)
- `step_index`: step number used for deduplication (`antigravity:<conversation-id>:<step_index>`)
- `created_at`: ISO timestamp

## Gemini 4 model family pricing

Antigravity logs Gemini 4 models with an effort suffix (`-minimal`, `-low`, `-medium`, `-high`, `-max`), such as `gemini-4-neon-medium`. Clausage normalizes these effort suffixes to the base Gemini 4 model (`gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-argon`, `gemini-4-carbon`) and falls back within the Gemini 4 family for newer versioned or preview variants.

## Privacy

- JSONL lines are reduced on the fly to step index, type, timestamp, model name, token counts, and tool-call names; `content`, `thinking`, and `tool_calls[].args` are dropped immediately.
- From `conversation_summaries.db`, only `conversation_id`, `title`, `workspace_uris`, `parent_conversation_id`, `nesting_depth`, and `conversation_parents` are selected; `preview`, `raw_summary`, and `conversations_fts` are never read.
- All other files under `~/.gemini/antigravity` (state protos, credentials, settings, etc.) are never opened.
