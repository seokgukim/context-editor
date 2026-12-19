# Context Editor

**Compress the context, not the history.**

Context Editor is a single-file Pi extension that lets the agent summarize its own work without rewriting the session log. It keeps recent steps in full, groups older steps into exponentially larger chunks, and preserves a reference to the original steps behind every summary.

The core idea comes entirely from Microsoft’s [Freehand](https://github.com/microsoft/freehand). This is an independent implementation for Pi with its own compaction strategy.

## Quick start

Download `context-editor.ts`, then start Pi from your project directory:

```sh
pi -e /path/to/context-editor.ts
```

The extension is off by default. Set `PI_CONTEXT_EDITOR=1` to start with it on:

```sh
PI_CONTEXT_EDITOR=1 pi -e /path/to/context-editor.ts
```

Set `PI_CONTEXT_EDITOR=0` or unset it to restore the default. Run `/context-editor` in Pi to toggle it for the current session. When you resume a session, a saved toggle takes precedence over the environment variable.

Turning the extension off stops it from applying summaries on the next model call and disables its history lookup tool. Turning it back on reuses saved summaries only if their original branch snapshot still matches.

## How compaction works

![128 rows become four summaries covering 64, 32, 16, and 8 rows, plus the eight newest rows unchanged.](images/compaction.png)

A **step** is a completed assistant response together with all its matching tool results. Each visible, unmodified step or applied summary counts as one **row**. The extension does not summarize user messages.

At 128 consecutive live rows (with no gaps in original step numbers), the extension asks the agent to compact that run. Starting from the newest rows and moving backward, each summary covers twice as many rows as the previous one:

| Rows (oldest = 1) | Size | Kept in context |
| --- | ---: | --- |
| 121–128 | 8 | All 8 rows, unchanged |
| 113–120 | 8 | 1 summary |
| 97–112 | 16 | 1 summary |
| 65–96 | 32 | 1 summary |
| 1–64 | 64 | 1 summary |

That leaves 12 rows: four summaries and the eight most recent rows. Each summary can use up to 2,048 UTF-8 bytes. On later passes, the agent folds earlier summaries into new ones.

The agent can also summarize unusually large tool outputs before reaching 128 rows. If Pi reports at least 128,000 tokens in use, the extension asks the agent to consider cleaning up before other work. These are instructions, not a hard context limit.

**Pi’s automatic compaction, overflow recovery, and `/compact` are unchanged.** The extension edits only the next model request, not Pi’s stored conversation or its compaction input. If Pi hides or changes any step in an extension summary’s range, the extension skips the whole range rather than applying a partial summary or bringing back removed messages. Pi’s own summary remains in context.

## Looking up original steps

Live row numbers change after compaction. An original step’s `seq` is its 1-based position on the full active branch, so it does not shift when older rows leave the model context. The assistant’s Pi entry ID identifies the step. Different branches can have different steps at the same `seq`; lookups always use the current branch.

If a summary cites `[Summary seq 42-57]`, the agent can call `context_editor_lookup` with `{"from":42,"to":49}` and then `{"from":50,"to":57}`. This works even after native compaction. Use `{"from":42,"to":57,"view":"index"}` to browse previews first. `original_steps` in `index.jsonl` gives the upper bound.

Text lookups accept up to eight steps per call and return up to 8,000 characters of history, with a continuation cursor for longer output. Index lookups accept up to 32 steps per call. The tool returns assistant and tool-result text, tool names, and result error flags. It does not return thinking blocks, provider signatures, tool arguments, images, or raw session entries.

## Testing & verification

**8/8 regression tests passed** with Node.js 26.13.0, Pi 1.10.0, and TypeBox 1.3.27. The [test suite](tests/context-editor.test.mjs) uses Pi’s real in-memory `SessionManager` and a small harness for extension hooks. It needs no model or API key.

| Area | Verified behavior |
| --- | --- |
| Summary validity | Valid edits survive reloads and new steps. Changed tool output, reordered requests, and divergent branches do not receive stale summaries. |
| Native compaction | After Pi drops steps 1–2, steps 3–4 keep their numbers and content. Pi’s own summary stays intact. |
| Original lookup | Compacted text remains accessible. Lookups omit thinking, signatures, and tool arguments, and long results can be read across pages. |
| Compaction plan | At 128 rows the extension requests the expected four ranges. Applying them leaves 12 rows with the newest eight unchanged. |

To reproduce from the repository root, install the **test-only dependencies** and run Node’s test runner:

```sh
npm install --no-save --package-lock=false @earendil-works/pi-coding-agent@1.10.0 typebox@1.3.27
node --experimental-strip-types --test tests/context-editor.test.mjs
```

The tests supply synthetic messages and summaries. They check how the extension handles them, not whether a model will follow the compaction prompt or preserve every important detail.

## Local files and privacy

The extension stores two files under `.pi.local/context-editor/<session-id>/` in your working directory:

- `index.jsonl` starts with a metadata line containing `base`, the original step count, the live row count, and any edit error. The remaining lines list editable rows, oldest first.
- `edits.json` stores summaries as `{"base":"<from the current index>","last_id":57,"rows":[{"from":42,"to":57,"summary":"…"}]}`. `last_id` records the highest step folded in the latest rewrite. Changes take effect on the next model call.

The `base` binds the file to the original ordered branch prefix, including tool results. Appending new steps does not invalidate it. A divergent branch, reordered or changed history, or a malformed file is handled without reusing previously applied edits. Nonempty legacy files without a `base` are ignored: review the current index and regenerate summaries rather than adding a new base to old ranges blindly.

Previews, summaries, and lookup results can contain source code, logs, or secrets. Lookup results are ordinary Pi tool results and can be sent to the model and saved in the session. To keep the local index and edits out of version control, add this line to your project’s `.gitignore`:

```gitignore
.pi.local/context-editor/
```
