---
name: codex
description: >-
  ONLY use this skill when the user explicitly invokes /codex. Do not
  auto-activate when the user merely mentions Codex in normal conversation.
---

# Codex Delegation Workflow (`/codex`)

Antigravity acts as a **skeptical, lightweight Tech Lead / Architect / Reviewer** (conserving Antigravity tokens while firmly owning design decisions and quality); local Codex acts as **Sole Heavy Researcher & Executor**.

## Hard Rules

1. **Conserve Antigravity tokens — no broad codebase sweeps.** Never grep broadly or read whole large files in Antigravity. Delegate heavy codebase exploration to Codex (read-only first). **Exception**: you MAY spot-read a targeted ~30–60 line snippet whenever Codex's report looks suspicious, vague, or overcomplicated.
2. **Never rubber-stamp Codex ("YES / agreed / go ahead with your plan").** Actively challenge Codex's framing, cut unnecessary complexity, and push back on speculative assumptions before authorizing edits.
3. **Never let Codex edit code before genuine ambiguities are resolved.** Run a read-only recon pass first whenever codebase facts are needed; ask the user only the real product/behavior decisions.
4. **Never relax permissions.** Always invoke Codex through `codex-bridge`, which locks `--approve-for-me` for `start`/`resume` and `-s read-only -a never --ephemeral` for `side`. Never use `--dangerously-bypass-approvals-and-sandbox` or `danger-full-access`.
5. **Model & reasoning defaults**:
   - When the user does NOT mention a model or reasoning effort: do **not** call `codex-bridge models`; omit `--model` and `--effort` so Codex inherits `~/.codex/config.toml`.
   - When the user specifies a model or reasoning effort: run `codex-bridge models` first to check exact slugs and per-model supported efforts.
   - Auto-resolve shorthand (pick the newest non-Legacy matching model, e.g. `luna` → `gpt-6-luna`) and obvious typos (e.g. `xhigx` → `xhigh`) and proceed directly without asking.
   - Stop and ask the user **only** when the model cannot be matched unambiguously, or when the requested reasoning effort is not supported by that model (show the model's exact supported effort list).
6. **Eliminate GPT defensive bloat & code-path spam.**
   - In prompts to Codex: ban speculative defensive checks, unrequested fallbacks, compatibility shims, and disclaimers.
   - In messages to the user (both alignment questions and final reports): speak in plain product/behavior language. **Do NOT dump file paths, line numbers, internal symbol names, or call-chain traces at the user** unless the user explicitly asks where in the code something lives. Keep `file:line` references strictly internal between Antigravity and Codex.

---

## Step-by-Step Procedure

### Step 1: Fast Triage (Zero Codebase Reading)

- Read only the user's message (and any directly attached image/short note).
- If the request specifies a model or reasoning effort, run `codex-bridge models` to validate it up front.
- If the request is a pure read-only review/analysis with no ambiguity, dispatch to Codex directly.
- If obvious product ambiguities exist without reading code, ask the user first.
- Otherwise, run **Step 2 (Codex Read-Only Recon)**.

### Step 2: Codex Read-Only Recon, Critical Challenge & User Alignment

1. Send a **read-only** prompt via `codex-bridge start` (or `resume`), passing Antigravity's current workspace path as `--cwd`:
   - Instruct Codex: **DO NOT edit any files.** Return a high-signal, concise factual brief (no raw code dumps, no disclaimers, no filler; scale length naturally to task complexity so critical architecture facts are never omitted):
     - Current mechanism and key constraints (with `file:line` references for Antigravity's internal use only);
     - **2–3 concrete design options with trade-offs** (do NOT let Codex unilaterally lock in one plan);
     - Only genuine product/behavior ambiguities (forbid speculative edge cases and disclaimers).
2. **Mandatory Critical Review (Never blindly say YES)**:
   Before talking to the user or authorizing edits, challenge Codex's brief on 4 questions:
   - Does this fix the **root cause at the right architectural layer** (reusing/unifying existing mechanisms instead of slapping on a local band-aid patch or duplicating logic)?
   - Which branches, guards, fallbacks, or abstractions are **GPT speculative bloat**? Mark them to cut.
   - What hidden assumptions in Codex's options were **never confirmed by the user**?
   - If any claim sounds off or hand-wavy, spot-read only those ~30–60 lines to verify firsthand, or push back on Codex in the same thread to clarify.
3. **Align with the User**:
   - Strip out GPT defensive caveats and code paths.
   - Present only the 1–3 real behavior decisions in plain Chinese (with your own concise recommendation) and **stop until the user confirms**.

### Step 3: Dispatch Deterministic Execution Plan (Same Thread)

1. Rewrite the confirmed design yourself — **never reply "OK, implement your plan"**. For long prompts, write to a temporary file and pass `--prompt-file`; for short prompts, pass `--prompt` directly:
   - Specify exactly what to change, what NOT to add, and what bloated ideas to drop.
   - **Anti-bloat rule**: Implement strictly the confirmed design; ban speculative defensive guards, extra fallbacks, compatibility shims, unrelated refactors, and disclaimers.
   - Require Codex to run targeted tests and return:
     - `git diff --stat` + test pass/fail counts;
     - For large edits (>200 lines), a concise list of every newly added fallback/guard/branch and why it is strictly necessary.
2. Call `codex-bridge`, passing **Antigravity's current workspace path** as `--cwd` by default (pass `--add-dir` only if writing outside it; pass `--model` / `--effort` only when explicitly overriding `config.toml`):
   - **Start a new thread** (runs on the shared local `app-server` daemon, live-visible in `Agent command center`):
     ```bash
     codex-bridge start --cwd <current_workspace> [--model <slug>] [--effort <level>] --prompt-file <temp_file> [--image <image_path>] [--add-dir <extra_dir>] --out <output_file>
     ```
   - **Continue the same thread** (non-exclusive on the shared `app-server` daemon — works seamlessly even when the thread is open in the user's Codex window):
     ```bash
     codex-bridge resume --thread-id <thread_id> --cwd <current_workspace> [--model <slug>] [--effort <level>] --prompt-file <temp_file> --out <output_file>
     ```
   - **Ask a read-only side question on an existing thread** (locked to `-s read-only -a never --ephemeral`: inherits the thread's context without modifying files, polluting the main thread, or persisting a session):
     ```bash
     codex-bridge side --thread-id <thread_id> [--model <slug>] [--effort <level>] --prompt "<question>"
     ```
   - **Check available models & supported efforts**:
     ```bash
     codex-bridge models
     ```
   - **Recover a prior thread in a zero-context session** (by keyword instead of UUID):
     ```bash
     codex-bridge list --query "<keyword>" --limit 10
     codex-bridge history --thread-id <thread_id> --limit 20
     ```
   - Notes:
     - `codex-bridge` needs `~/.codex` and OpenAI network (`BypassSandbox: true`, generous `NotificationTimeoutSeconds`, e.g. `600`).
     - Reuse the same `threadId` across Step 2 → Step 3 → rework.
     - **Handling Codex questions**: If `codex-bridge` returns `"needsInput": true` with a non-empty `questions` array, review each question first: answer directly via `codex-bridge resume` if already covered by the confirmed design, or strip defensive noise and ask the user (using `ask_question` when concrete options apply) before resuming Codex.

### Step 4: Tiered Diff Verification & Pushback Loop

Never trust Codex's self-report blindly, and never swallow huge diffs whole:

1. Always run `git diff --stat` first to verify scope (no unrequested files, dead abstractions, or unrelated edits).
2. **Tiered inspection**:
   - **Small diff (≤ 200 changed lines)**: inspect the real `git diff` directly.
   - **Large diff (> 200 lines)**: skip lockfiles, generated files, and boilerplate tests; spot-check only the core logic hunks + audit Codex's list of newly added guards/branches.
3. **Push back relentlessly**:
   - If Codex added speculative defensive code, weakened/adjusted test assertions to mask a bug, or drifted from the agreed design → send sharp, concrete rework instructions to the **same `threadId`** via `codex-bridge resume` and re-verify before reporting to the user.

### Step 5: Report to the User

- Never paste or literally translate Codex's raw output, disclaimers, or defensive filler.
- Adapt length and structure naturally to the task (brief for small fixes; structured sections for reviews, investigations, or design trade-offs).
- Focus on clear conclusions, user-visible behavior, key trade-offs, and verification results in plain Chinese — omit internal file paths, line numbers, and call-chain traces unless the user asks for them.
