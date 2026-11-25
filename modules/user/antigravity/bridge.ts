#!/usr/bin/env bun
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import type { Duplex } from "node:stream";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import readline from "node:readline";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

const DEFAULT_LIST_LIMIT = 15;
const DEFAULT_HISTORY_LIMIT = 20;
const DEFAULT_MAX_CHARS = 4000;

const LOCKED_APPROVAL_POLICY = "on-request" as const;
const LOCKED_APPROVALS_REVIEWER = "auto_review" as const;
const LOCKED_SANDBOX_MODE = "workspace-write" as const;

const ALLOWED_EFFORTS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
] as const;

type ModelReasoningEffort = (typeof ALLOWED_EFFORTS)[number];
type CommandKind = "start" | "resume" | "side" | "list" | "history" | "models";

interface CliArgs {
  readonly command: CommandKind;
  readonly threadId?: string;
  readonly query?: string;
  readonly cwd: string;
  readonly cwdFilter?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly skipGitRepoCheck: boolean;
  readonly includeArchived: boolean;
  readonly includeHidden: boolean;
  readonly limit?: number;
  readonly maxChars: number;
  readonly prompt?: string;
  readonly promptFile?: string;
  readonly images: readonly string[];
  readonly additionalDirs: readonly string[];
  readonly outPath?: string;
}

interface Usage {
  readonly input_tokens: number;
  readonly cached_input_tokens: number;
  readonly cache_write_input_tokens: number;
  readonly output_tokens: number;
  readonly reasoning_output_tokens: number;
}

interface QuestionOption {
  readonly label: string;
  readonly description?: string;
}

interface CodexQuestion {
  readonly source: "request_user_input" | "agent_message";
  readonly id?: string;
  readonly header?: string;
  readonly question: string;
  readonly options: readonly QuestionOption[];
}

interface AppServerBridgeOutput {
  readonly delivery: "app-server";
  readonly status: "completed" | "needs_input" | "interrupted";
  readonly needsInput: boolean;
  readonly questions: readonly CodexQuestion[];
  readonly threadId: string;
  readonly turnId: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly cwd: string;
  readonly permissions: {
    readonly approvalPolicy: typeof LOCKED_APPROVAL_POLICY;
    readonly approvalsReviewer: typeof LOCKED_APPROVALS_REVIEWER;
    readonly sandbox: typeof LOCKED_SANDBOX_MODE;
  };
  readonly finalResponse: string;
  readonly usage: Usage | null;
  readonly itemCount: number;
  readonly outPath: string | null;
}

interface SideBridgeOutput {
  readonly delivery: "side";
  readonly sourceThreadId: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly cwd: string;
  readonly permissionFlag: "read-only";
  readonly ephemeral: true;
  readonly finalResponse: string;
  readonly usage: Usage | null;
  readonly itemCount: number;
  readonly outPath: string | null;
}

interface ThreadSummary {
  readonly threadId: string;
  readonly name: string | null;
  readonly preview: string;
  readonly source: string;
  readonly model: string | null;
  readonly cwd: string;
  readonly updatedAt: string;
  readonly rolloutPath: string | null;
}

interface HistoryMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly timestampMs: number | null;
}

interface HistoryOutput {
  readonly thread: ThreadSummary;
  readonly source: "thread_history_db" | "rollout_jsonl";
  readonly totalMessages: number;
  readonly returnedMessages: number;
  readonly messages: readonly HistoryMessage[];
}

interface ModelInfo {
  readonly slug: string;
  readonly displayName: string;
  readonly description: string;
  readonly defaultEffort: string | null;
  readonly supportedEfforts: readonly string[];
  readonly visibility: string;
}

interface ModelsOutput {
  readonly configDefaultModel: string | null;
  readonly configDefaultEffort: string | null;
  readonly models: readonly ModelInfo[];
}

interface ResolvedCodexCommand {
  readonly executable: string;
  readonly prefixArgs: readonly string[];
}

interface ExecRunResult {
  readonly exitCode: number;
  readonly stderrText: string;
  readonly threadId: string | null;
  readonly finalResponse: string;
  readonly usage: Usage | null;
  readonly itemCount: number;
  readonly failureMessage: string | null;
}

interface ConfigDefaults {
  readonly model: string | null;
  readonly effort: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isAllowedEffort(value: string): value is ModelReasoningEffort {
  return (ALLOWED_EFFORTS as readonly string[]).includes(value);
}

function logStderr(line: string): void {
  process.stderr.write(`${line}\n`);
}

function resolveCodexHome(): string {
  const fromEnv = process.env["CODEX_HOME"];
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    return path.resolve(fromEnv);
  }
  return path.join(os.homedir(), ".codex");
}

function resolveCodexCommand(): ResolvedCodexCommand {
  const envBin = process.env["CODEX_BIN"];
  if (envBin !== undefined && envBin.trim() !== "") {
    return { executable: envBin.trim(), prefixArgs: [] };
  }

  const daemonBin = path.join(
    resolveCodexHome(),
    "packages",
    "app-server-daemon",
    "current",
    "bin",
    "codex",
  );
  if (existsSync(daemonBin)) {
    return { executable: daemonBin, prefixArgs: [] };
  }

  const bunCodex = path.join(os.homedir(), ".bun", "bin", "codex");
  if (existsSync(bunCodex)) {
    return { executable: "bun", prefixArgs: [bunCodex] };
  }

  return { executable: "codex", prefixArgs: [] };
}

function resolveAppServerSocketPath(): string {
  return path.join(
    resolveCodexHome(),
    "app-server-control",
    "app-server-control.sock",
  );
}

function ensureAppServerDaemonStarted(): void {
  const codexCmd = resolveCodexCommand();
  const proc = spawnSync(
    codexCmd.executable,
    [...codexCmd.prefixArgs, "app-server", "daemon", "start"],
    { encoding: "utf8", timeout: 15_000 },
  );
  if (proc.status !== 0) {
    const detail = (proc.stderr || proc.stdout || "").trim();
    throw new Error(
      `Failed to start Codex app-server daemon (exit ${proc.status ?? 1}): ${detail}`,
    );
  }
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0);
  }
  return Buffer.concat([header, mask, masked]);
}

function connectUnixWebSocket(socketPath: string): Promise<Duplex> {
  return new Promise<Duplex>((resolve, reject) => {
    const key = crypto.randomBytes(16).toString("base64");
    const req = http.request({
      socketPath,
      path: "/",
      headers: {
        Host: "localhost",
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": key,
      },
    });

    req.once("upgrade", (_res, socket, head) => {
      if (head.length > 0) {
        socket.unshift(head);
      }
      resolve(socket);
    });
    req.once("response", (res) => {
      res.resume();
      reject(
        new Error(
          `Expected WebSocket upgrade (101) from app-server, got HTTP ${res.statusCode ?? "?"}`,
        ),
      );
    });
    req.once("error", reject);
    req.end();
  });
}

class AppServerClient {
  private readonly socket: Duplex;
  private buffer: Buffer = Buffer.alloc(0);
  private fragOpcode: number | null = null;
  private fragChunks: Buffer[] = [];
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
    }
  >();
  private readonly notificationListeners: Array<
    (msg: Record<string, unknown>) => void
  > = [];
  private readonly serverRequestListeners: Array<
    (req: {
      readonly id: unknown;
      readonly method: string;
      readonly params: Record<string, unknown> | null;
    }) => boolean
  > = [];
  private readonly closeListeners: Array<(error: Error) => void> = [];

  private constructor(socket: Duplex) {
    this.socket = socket;
    this.socket.on("data", (chunk: Buffer) => this.onData(chunk));
    this.socket.on("error", (err: Error) => this.onDisconnect(err));
    this.socket.on("close", () =>
      this.onDisconnect(new Error("Codex app-server WebSocket closed")),
    );
  }

  static async connect(): Promise<AppServerClient> {
    const socketPath = resolveAppServerSocketPath();
    let socket: Duplex;
    try {
      if (!existsSync(socketPath)) {
        ensureAppServerDaemonStarted();
      }
      socket = await connectUnixWebSocket(socketPath);
    } catch {
      ensureAppServerDaemonStarted();
      socket = await connectUnixWebSocket(socketPath);
    }

    const client = new AppServerClient(socket);
    await client.request("initialize", {
      clientInfo: { name: "codex-bridge", version: "3.0.0" },
    });
    client.notify("initialized");
    return client;
  }

  onNotification(listener: (msg: Record<string, unknown>) => void): () => void {
    this.notificationListeners.push(listener);
    return () => {
      const idx = this.notificationListeners.indexOf(listener);
      if (idx >= 0) {
        this.notificationListeners.splice(idx, 1);
      }
    };
  }

  onServerRequest(
    listener: (req: {
      readonly id: unknown;
      readonly method: string;
      readonly params: Record<string, unknown> | null;
    }) => boolean,
  ): () => void {
    this.serverRequestListeners.push(listener);
    return () => {
      const idx = this.serverRequestListeners.indexOf(listener);
      if (idx >= 0) {
        this.serverRequestListeners.splice(idx, 1);
      }
    };
  }

  respond(id: unknown, result: Record<string, unknown>): void {
    this.sendJson({ jsonrpc: "2.0", id, result });
  }

  respondError(id: unknown, code: number, message: string): void {
    this.sendJson({ jsonrpc: "2.0", id, error: { code, message } });
  }

  onClose(listener: (error: Error) => void): () => void {
    this.closeListeners.push(listener);
    return () => {
      const idx = this.closeListeners.indexOf(listener);
      if (idx >= 0) {
        this.closeListeners.splice(idx, 1);
      }
    };
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      this.socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
    } catch {
      // ignore close write errors
    }
    this.socket.destroy();
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) {
      payload["params"] = params;
    }
    this.sendJson(payload);
  }

  request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) {
      payload["params"] = params;
    }

    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.sendJson(payload);
      } catch (err: unknown) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendJson(payload: Record<string, unknown>): void {
    const text = JSON.stringify(payload);
    this.socket.write(encodeWsFrame(0x1, Buffer.from(text, "utf8")));
  }

  private onDisconnect(error: Error): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const entry of this.pending.values()) {
      entry.reject(error);
    }
    this.pending.clear();
    for (const listener of [...this.closeListeners]) {
      listener(error);
    }
  }

  private onData(chunk: Buffer): void {
    this.buffer =
      this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0] ?? 0;
      const b1 = this.buffer[1] ?? 0;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this.buffer.length < 4) {
          return;
        }
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) {
          return;
        }
        len = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + len) {
        return;
      }

      let payload = this.buffer.subarray(
        offset + maskLen,
        offset + maskLen + len,
      );
      if (masked) {
        const maskKey = this.buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.alloc(len);
        for (let i = 0; i < len; i += 1) {
          unmasked[i] = (payload[i] ?? 0) ^ (maskKey[i & 3] ?? 0);
        }
        payload = unmasked;
      }

      this.buffer = this.buffer.subarray(offset + maskLen + len);
      this.handleFrame(fin, opcode, payload);
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === 0x9) {
      // Ping -> reply with Pong
      this.socket.write(encodeWsFrame(0xa, payload));
      return;
    }
    if (opcode === 0xa) {
      return;
    }
    if (opcode === 0x8) {
      this.close();
      return;
    }

    if (opcode === 0x0) {
      if (this.fragOpcode === null) {
        return;
      }
      this.fragChunks.push(Buffer.from(payload));
      if (fin) {
        const full = Buffer.concat(this.fragChunks);
        const op = this.fragOpcode;
        this.fragOpcode = null;
        this.fragChunks = [];
        if (op === 0x1) {
          this.handleTextMessage(full.toString("utf8"));
        }
      }
      return;
    }

    if (!fin) {
      this.fragOpcode = opcode;
      this.fragChunks = [Buffer.from(payload)];
      return;
    }

    if (opcode === 0x1) {
      this.handleTextMessage(payload.toString("utf8"));
    }
  }

  private handleTextMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRecord(parsed)) {
      return;
    }

    const id = parsed["id"];
    const method = asString(parsed["method"]);

    if (id !== undefined && method !== null) {
      const rawParams = parsed["params"];
      const reqParams = isRecord(rawParams) ? rawParams : null;
      this.handleServerRequest(id, method, reqParams);
      return;
    }

    if (typeof id === "number") {
      const waiter = this.pending.get(id);
      if (waiter !== undefined) {
        this.pending.delete(id);
        const errObj = parsed["error"];
        if (errObj !== undefined && errObj !== null) {
          waiter.reject(
            new Error(`RPC error: ${JSON.stringify(errObj)}`),
          );
        } else {
          waiter.resolve(parsed["result"]);
        }
      }
      return;
    }

    if (method !== null) {
      for (const listener of [...this.notificationListeners]) {
        listener(parsed);
      }
    }
  }

  private handleServerRequest(
    id: unknown,
    method: string,
    params: Record<string, unknown> | null,
  ): void {
    for (const listener of [...this.serverRequestListeners]) {
      if (listener({ id, method, params })) {
        return;
      }
    }
    // Unhandled server request for another thread on the shared daemon: ignore
    // so we never interfere with other active Codex sessions.
  }
}

function readConfigDefaults(): ConfigDefaults {
  const configPath = path.join(resolveCodexHome(), "config.toml");
  if (!existsSync(configPath)) {
    return { model: null, effort: null };
  }

  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch {
    return { model: null, effort: null };
  }

  let model: string | null = null;
  let effort: string | null = null;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    if (line.startsWith("[")) {
      break;
    }
    const modelMatch = /^model\s*=\s*"([^"]+)"/.exec(line);
    if (modelMatch?.[1] !== undefined) {
      model = modelMatch[1];
      continue;
    }
    const effortMatch = /^model_reasoning_effort\s*=\s*"([^"]+)"/.exec(line);
    if (effortMatch?.[1] !== undefined) {
      effort = effortMatch[1];
    }
  }

  return { model, effort };
}

function parseModelsPayload(parsed: unknown): readonly ModelInfo[] {
  if (!isRecord(parsed)) {
    return [];
  }
  const rawModels = parsed["models"];
  if (!Array.isArray(rawModels)) {
    return [];
  }

  const models: ModelInfo[] = [];
  for (const entry of rawModels) {
    if (!isRecord(entry)) {
      continue;
    }
    const slug = asString(entry["slug"]);
    if (slug === null || slug.trim() === "") {
      continue;
    }
    const displayName = asString(entry["display_name"]) ?? slug;
    const description = asString(entry["description"]) ?? "";
    const defaultEffort = asString(entry["default_reasoning_level"]);
    const visibility = asString(entry["visibility"]) ?? "list";

    const supportedEfforts: string[] = [];
    const levels = entry["supported_reasoning_levels"];
    if (Array.isArray(levels)) {
      for (const lvl of levels) {
        if (isRecord(lvl)) {
          const eff = asString(lvl["effort"]);
          if (eff !== null && eff.trim() !== "") {
            supportedEfforts.push(eff);
          }
        }
      }
    }

    models.push({
      slug,
      displayName,
      description,
      defaultEffort,
      supportedEfforts,
      visibility,
    });
  }

  return models;
}

function readModelsFromCli(): readonly ModelInfo[] {
  const codexCmd = resolveCodexCommand();
  const proc = spawnSync(
    codexCmd.executable,
    [...codexCmd.prefixArgs, "debug", "models"],
    {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: 15_000,
    },
  );
  if (proc.status !== 0 || typeof proc.stdout !== "string") {
    const errText = typeof proc.stderr === "string" ? proc.stderr.trim() : "";
    throw new Error(
      `codex debug models failed (exit ${proc.status ?? 1}): ${errText}`,
    );
  }
  const parsed: unknown = JSON.parse(proc.stdout);
  return parseModelsPayload(parsed);
}

function listCodexModels(includeHidden: boolean): ModelsOutput {
  const defaults = readConfigDefaults();
  const all = readModelsFromCli();
  const filtered = includeHidden
    ? all
    : all.filter((m) => m.visibility === "list");

  return {
    configDefaultModel: defaults.model,
    configDefaultEffort: defaults.effort,
    models: filtered,
  };
}

function suggestCloseModels(
  requested: string,
  candidates: readonly ModelInfo[],
): readonly string[] {
  const needle = requested.toLowerCase().replace(/[^a-z0-9]/g, "");
  const tokens = requested
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);

  const scored: Array<{ readonly slug: string; readonly score: number }> = [];
  for (const m of candidates) {
    const slugLower = m.slug.toLowerCase();
    const normSlug = slugLower.replace(/[^a-z0-9]/g, "");
    let score = 0;
    if (normSlug.includes(needle) || needle.includes(normSlug)) {
      score += 5;
    }
    for (const token of tokens) {
      if (slugLower.includes(token)) {
        score += 2;
      }
    }
    if (score > 0) {
      scored.push({ slug: m.slug, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 6).map((s) => s.slug);
}

function validateModelAndEffort(
  model: string | undefined,
  effort: string | undefined,
): ConfigDefaults {
  const defaults = readConfigDefaults();
  if (model === undefined && effort === undefined) {
    return defaults;
  }

  const allModels = readModelsFromCli();
  const visibleModels = allModels.filter((m) => m.visibility === "list");
  const lookupPool = visibleModels.length > 0 ? visibleModels : allModels;

  let matchedModel: ModelInfo | undefined;
  const targetModelSlug = model ?? defaults.model ?? undefined;

  if (model !== undefined) {
    matchedModel = allModels.find((m) => m.slug === model);
    if (matchedModel === undefined) {
      const close = suggestCloseModels(model, lookupPool);
      const hint =
        close.length > 0
          ? `Did you mean: ${close.join(", ")}?`
          : `Available models: ${lookupPool.map((m) => m.slug).join(", ")}`;
      throw new Error(`Unknown Codex model "${model}". ${hint}`);
    }
  } else if (targetModelSlug !== undefined) {
    matchedModel = allModels.find((m) => m.slug === targetModelSlug);
  }

  if (effort !== undefined) {
    if (
      matchedModel !== undefined &&
      matchedModel.supportedEfforts.length > 0
    ) {
      if (!matchedModel.supportedEfforts.includes(effort)) {
        throw new Error(
          `Unsupported reasoning effort "${effort}" for model "${matchedModel.slug}". Supported: ${matchedModel.supportedEfforts.join(", ")}`,
        );
      }
    } else if (!isAllowedEffort(effort)) {
      throw new Error(
        `Invalid reasoning effort "${effort}". Allowed: ${ALLOWED_EFFORTS.join(", ")}`,
      );
    }
  }

  return defaults;
}

function rowToThreadSummary(row: Record<string, unknown>): ThreadSummary {
  const id = asString(row["id"]) ?? "";
  const name = asString(row["name"]);
  const rawPreview =
    asString(row["preview"]) ??
    asString(row["title"]) ??
    asString(row["first_user_message"]) ??
    "";
  const preview = rawPreview.replace(/\s+/g, " ").trim().slice(0, 120);
  const source = asString(row["source"]) ?? "unknown";
  const model = asString(row["model"]);
  const cwd = asString(row["cwd"]) ?? "";
  const updatedSec = asNumber(row["updated_at"]) ?? 0;
  const updatedAt =
    updatedSec > 0 ? new Date(updatedSec * 1000).toISOString() : "";
  const rolloutPath = asString(row["rollout_path"]);

  return {
    threadId: id,
    name: name !== null && name.trim() !== "" ? name : null,
    preview,
    source,
    model,
    cwd,
    updatedAt,
    rolloutPath,
  };
}

function listCodexThreads(input: {
  readonly query?: string;
  readonly threadId?: string;
  readonly cwd?: string;
  readonly includeArchived?: boolean;
  readonly limit?: number;
}): ThreadSummary[] {
  const stateDbPath = path.join(resolveCodexHome(), "state_5.sqlite");
  if (!existsSync(stateDbPath)) {
    throw new Error(`Codex state DB not found: ${stateDbPath}`);
  }

  const db = new DatabaseSync(stateDbPath, { readOnly: true });
  try {
    const conditions: string[] = ["source NOT LIKE '%subagent%'"];
    const params: SQLInputValue[] = [];

    if (input.includeArchived !== true) {
      conditions.push("archived = 0");
    }
    if (input.cwd !== undefined && input.cwd.trim() !== "") {
      conditions.push("LOWER(cwd) = LOWER(?)");
      params.push(input.cwd.trim());
    }
    if (input.threadId !== undefined && input.threadId.trim() !== "") {
      conditions.push("id LIKE ?");
      params.push(`${input.threadId.trim()}%`);
    }
    if (input.query !== undefined && input.query.trim() !== "") {
      const like = `%${input.query.trim()}%`;
      conditions.push(
        "(LOWER(COALESCE(name, '')) LIKE LOWER(?) OR LOWER(COALESCE(title, '')) LIKE LOWER(?) OR LOWER(COALESCE(preview, '')) LIKE LOWER(?) OR LOWER(COALESCE(first_user_message, '')) LIKE LOWER(?) OR LOWER(id) LIKE LOWER(?))",
      );
      params.push(like, like, like, like, like);
    }

    const sql = [
      "SELECT id, name, title, preview, first_user_message, source, model, cwd, updated_at, rollout_path",
      "FROM threads",
      `WHERE ${conditions.join(" AND ")}`,
      "ORDER BY updated_at DESC",
      "LIMIT ?",
    ].join(" ");
    params.push(input.limit ?? DEFAULT_LIST_LIMIT);

    const rows = db.prepare(sql).all(...params);
    const summaries: ThreadSummary[] = [];
    for (const row of rows) {
      if (isRecord(row)) {
        summaries.push(rowToThreadSummary(row));
      }
    }
    return summaries;
  } finally {
    db.close();
  }
}

function resolveSingleThread(selector: {
  readonly threadId?: string;
  readonly query?: string;
  readonly cwd?: string;
}): ThreadSummary {
  const hasId =
    selector.threadId !== undefined && selector.threadId.trim() !== "";
  const hasQuery = selector.query !== undefined && selector.query.trim() !== "";
  if (!hasId && !hasQuery) {
    throw new Error("Either --thread-id or --query is required.");
  }

  const matches = listCodexThreads({
    includeArchived: true,
    limit: 10,
    ...(selector.threadId !== undefined ? { threadId: selector.threadId } : {}),
    ...(selector.query !== undefined ? { query: selector.query } : {}),
    ...(selector.cwd !== undefined ? { cwd: selector.cwd } : {}),
  });

  if (matches.length === 0) {
    throw new Error(
      `No matching Codex thread found for ${selector.threadId ?? selector.query ?? "(empty)"}.`,
    );
  }

  if (selector.threadId !== undefined) {
    const exact = matches.find((m) => m.threadId === selector.threadId);
    if (exact !== undefined) {
      return exact;
    }
  }

  if (matches.length === 1) {
    const only = matches[0];
    if (only !== undefined) {
      return only;
    }
  }

  const previewList = matches
    .map(
      (m) =>
        `  - ${m.threadId} | ${m.name ?? m.preview.slice(0, 50)} | ${m.updatedAt}`,
    )
    .join("\n");
  throw new Error(
    `Multiple Codex threads matched. Please refine --query or pass an exact --thread-id:\n${previewList}`,
  );
}

function truncateText(text: string, maxChars: number): string {
  if (maxChars === 0 || text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

function extractTextFromContentArray(content: unknown): string {
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) {
      continue;
    }
    const text = asString(part["text"]);
    if (text !== null && text.trim() !== "") {
      parts.push(text);
    } else if (part["type"] === "localImage" || part["type"] === "image") {
      const imgPath = asString(part["path"]) ?? asString(part["url"]) ?? "image";
      parts.push(`[Image: ${imgPath}]`);
    }
  }
  return parts.join("\n").trim();
}

function readMessagesFromHistoryDb(threadId: string): HistoryMessage[] {
  const historyDbPath = path.join(resolveCodexHome(), "thread_history_1.sqlite");
  if (!existsSync(historyDbPath)) {
    return [];
  }

  const db = new DatabaseSync(historyDbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        "SELECT item_type, item_json, created_at_ms FROM thread_items WHERE thread_id = ? AND item_type IN ('userMessage', 'agentMessage') ORDER BY rollout_ordinal ASC",
      )
      .all(threadId);

    const messages: HistoryMessage[] = [];
    for (const row of rows) {
      if (!isRecord(row)) {
        continue;
      }
      const itemType = asString(row["item_type"]);
      const itemJson = asString(row["item_json"]);
      const createdAtMs = asNumber(row["created_at_ms"]);
      if (itemType === null || itemJson === null) {
        continue;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(itemJson);
      } catch {
        continue;
      }
      if (!isRecord(parsed)) {
        continue;
      }

      if (itemType === "userMessage") {
        const text = extractTextFromContentArray(parsed["content"]);
        if (text !== "") {
          messages.push({ role: "user", text, timestampMs: createdAtMs });
        }
      } else if (itemType === "agentMessage") {
        const text = asString(parsed["text"])?.trim() ?? "";
        if (text !== "") {
          messages.push({ role: "assistant", text, timestampMs: createdAtMs });
        }
      }
    }
    return messages;
  } finally {
    db.close();
  }
}

async function readMessagesFromRollout(
  rolloutPath: string,
): Promise<HistoryMessage[]> {
  if (!existsSync(rolloutPath)) {
    return [];
  }
  const raw = await readFile(rolloutPath, "utf8");
  const lines = raw.split(/\r?\n/);
  const messages: HistoryMessage[] = [];

  for (const line of lines) {
    if (line.trim() === "") {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed["type"] !== "response_item") {
      continue;
    }
    const payload = parsed["payload"];
    if (!isRecord(payload) || payload["type"] !== "message") {
      continue;
    }
    const role = asString(payload["role"]);
    if (role !== "user" && role !== "assistant") {
      continue;
    }
    const text = extractTextFromContentArray(payload["content"]);
    if (text === "") {
      continue;
    }
    const tsRaw = asString(parsed["timestamp"]);
    const tsMs = tsRaw !== null ? Date.parse(tsRaw) : Number.NaN;
    messages.push({
      role,
      text,
      timestampMs: Number.isFinite(tsMs) ? tsMs : null,
    });
  }

  return messages;
}

async function readCodexHistory(args: CliArgs): Promise<HistoryOutput> {
  const thread = resolveSingleThread({
    ...(args.threadId !== undefined ? { threadId: args.threadId } : {}),
    ...(args.query !== undefined ? { query: args.query } : {}),
    ...(args.cwdFilter !== undefined ? { cwd: args.cwdFilter } : {}),
  });

  let source: "thread_history_db" | "rollout_jsonl" = "thread_history_db";
  let allMessages = readMessagesFromHistoryDb(thread.threadId);

  if (allMessages.length === 0 && thread.rolloutPath !== null) {
    source = "rollout_jsonl";
    allMessages = await readMessagesFromRollout(thread.rolloutPath);
  }

  const limit = args.limit ?? DEFAULT_HISTORY_LIMIT;
  const sliced =
    limit === 0 || allMessages.length <= limit
      ? allMessages
      : allMessages.slice(allMessages.length - limit);

  const formatted: HistoryMessage[] = sliced.map((m) => ({
    role: m.role,
    text: truncateText(m.text, args.maxChars),
    timestampMs: m.timestampMs,
  }));

  return {
    thread,
    source,
    totalMessages: allMessages.length,
    returnedMessages: formatted.length,
    messages: formatted,
  };
}

function buildAppServerUserInput(
  prompt: string,
  images: readonly string[],
): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = [];
  if (prompt.trim() !== "") {
    input.push({ type: "text", text: prompt });
  }
  for (const img of images) {
    input.push({ type: "localImage", path: path.resolve(img) });
  }
  if (input.length === 0) {
    throw new Error("A non-empty prompt or at least one image is required.");
  }
  return input;
}

function parseAppServerUsage(raw: unknown): Usage | null {
  if (!isRecord(raw)) {
    return null;
  }
  const last = raw["last"];
  if (!isRecord(last)) {
    return null;
  }
  const inputTokens = asNumber(last["inputTokens"]);
  const cachedTokens = asNumber(last["cachedInputTokens"]);
  const outputTokens = asNumber(last["outputTokens"]);
  if (inputTokens === null || cachedTokens === null || outputTokens === null) {
    return null;
  }
  return {
    input_tokens: inputTokens,
    cached_input_tokens: cachedTokens,
    cache_write_input_tokens: asNumber(last["cacheWriteInputTokens"]) ?? 0,
    output_tokens: outputTokens,
    reasoning_output_tokens: asNumber(last["reasoningOutputTokens"]) ?? 0,
  };
}

function logAppServerCompletedItem(item: Record<string, unknown>): string | null {
  const itemType = asString(item["type"]);
  switch (itemType) {
    case "agentMessage": {
      const text = asString(item["text"]) ?? "";
      logStderr(`[agent_message] ${text.replace(/\s+/g, " ").slice(0, 120)}`);
      return text;
    }
    case "commandExecution": {
      const cmd = asString(item["command"]) ?? "";
      const exitCode = asNumber(item["exitCode"]);
      const status = asString(item["status"]) ?? "";
      logStderr(
        `[command exit=${exitCode === null ? "?" : String(exitCode)} status=${status}] ${cmd.slice(0, 120)}`,
      );
      return null;
    }
    case "fileChange": {
      const status = asString(item["status"]) ?? "";
      const changes = Array.isArray(item["changes"]) ? item["changes"] : [];
      const paths = changes
        .filter(isRecord)
        .map((c) => `${asString(c["kind"]) ?? "?"}:${asString(c["path"]) ?? "?"}`)
        .join(", ");
      logStderr(`[file_change status=${status}] ${paths}`);
      return null;
    }
    default: {
      return null;
    }
  }
}

function parseRequestUserInputQuestions(raw: unknown): CodexQuestion[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: CodexQuestion[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) {
      continue;
    }
    const question = asString(entry["question"]);
    if (question === null || question.trim() === "") {
      continue;
    }
    const id = asString(entry["id"]) ?? undefined;
    const header = asString(entry["header"]) ?? undefined;
    const options: QuestionOption[] = [];
    if (Array.isArray(entry["options"])) {
      for (const opt of entry["options"]) {
        if (!isRecord(opt)) {
          continue;
        }
        const label = asString(opt["label"]);
        if (label === null || label.trim() === "") {
          continue;
        }
        const description = asString(opt["description"]) ?? undefined;
        options.push({
          label,
          ...(description !== undefined && description.trim() !== ""
            ? { description }
            : {}),
        });
      }
    }
    out.push({
      source: "request_user_input",
      question,
      options,
      ...(id !== undefined ? { id } : {}),
      ...(header !== undefined ? { header } : {}),
    });
  }
  return out;
}

function parseAgentMessageQuestions(raw: unknown): CodexQuestion[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: CodexQuestion[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) {
      continue;
    }
    const title = asString(entry["title"]);
    if (title === null || title.trim() === "") {
      continue;
    }
    const options: QuestionOption[] = [];
    if (Array.isArray(entry["options"])) {
      for (const opt of entry["options"]) {
        const label = asString(opt);
        if (label !== null && label.trim() !== "") {
          options.push({ label });
        }
      }
    }
    out.push({
      source: "agent_message",
      question: title,
      options,
    });
  }
  return out;
}

async function runAppServerTurn(options: {
  readonly mode: "start" | "resume";
  readonly threadId?: string;
  readonly cwd: string;
  readonly prompt: string;
  readonly images: readonly string[];
  readonly additionalDirs: readonly string[];
  readonly model?: string;
  readonly effort?: string;
  readonly outPath?: string;
  readonly defaultModel: string | null;
  readonly defaultEffort: string | null;
}): Promise<AppServerBridgeOutput> {
  const userInput = buildAppServerUserInput(options.prompt, options.images);
  const client = await AppServerClient.connect();

  try {
    let threadId: string;
    if (options.mode === "start") {
      const startParams: Record<string, unknown> = {
        cwd: options.cwd,
        approvalPolicy: LOCKED_APPROVAL_POLICY,
        approvalsReviewer: LOCKED_APPROVALS_REVIEWER,
        sandbox: LOCKED_SANDBOX_MODE,
      };
      if (options.model !== undefined) {
        startParams["model"] = options.model;
      }
      const res = await client.request("thread/start", startParams);
      const threadObj = isRecord(res) ? res["thread"] : null;
      const id = isRecord(threadObj) ? asString(threadObj["id"]) : null;
      if (id === null || id === "") {
        throw new Error(`Unexpected thread/start response: ${JSON.stringify(res)}`);
      }
      threadId = id;
      logStderr(`[thread.started] thread_id=${threadId}`);
    } else {
      if (options.threadId === undefined || options.threadId === "") {
        throw new Error("threadId is required for resume.");
      }
      threadId = options.threadId;
      const resumeParams: Record<string, unknown> = {
        threadId,
        excludeTurns: true,
        cwd: options.cwd,
        approvalPolicy: LOCKED_APPROVAL_POLICY,
        approvalsReviewer: LOCKED_APPROVALS_REVIEWER,
        sandbox: LOCKED_SANDBOX_MODE,
      };
      if (options.model !== undefined) {
        resumeParams["model"] = options.model;
      }
      await client.request("thread/resume", resumeParams);
      logStderr(`[thread.resumed] thread_id=${threadId}`);
    }

    let expectedTurnId: string | null = null;
    let finalResponse = "";
    const deltasByItem = new Map<string, string[]>();
    const collectedQuestions: CodexQuestion[] = [];
    let pausedForUserInput = false;
    let completedStatus: "completed" | "interrupted" = "completed";
    let usage: Usage | null = null;
    let itemCount = 0;

    let resolveDone!: () => void;
    let rejectDone!: (err: Error) => void;
    const donePromise = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    const unsubClose = client.onClose((err) => rejectDone(err));
    const unsubServerReq = client.onServerRequest(({ id, method, params }) => {
      const reqThreadId = params !== null ? asString(params["threadId"]) : null;
      if (reqThreadId !== null && reqThreadId !== threadId) {
        return false;
      }

      if (method === "item/tool/requestUserInput") {
        const qs =
          params !== null
            ? parseRequestUserInputQuestions(params["questions"])
            : [];
        for (const q of qs) {
          collectedQuestions.push(q);
          logStderr(
            `[question] ${q.header ? `${q.header}: ` : ""}${q.question}`,
          );
        }
        pausedForUserInput = true;
        // Return empty response and interrupt the turn cleanly so Codex stops
        // without guessing an answer or modifying files.
        client.respond(id, { answers: {} });
        const reqTurnId =
          (params !== null ? asString(params["turnId"]) : null) ??
          expectedTurnId;
        if (reqTurnId !== null) {
          client
            .request("turn/interrupt", { threadId, turnId: reqTurnId })
            .catch(() => {});
        }
        return true;
      }

      if (
        method === "item/commandExecution/requestApproval" ||
        method === "item/fileChange/requestApproval"
      ) {
        logStderr(
          `[server-request] ${method} (declining; only auto_review is permitted)`,
        );
        client.respond(id, { decision: "decline" });
        return true;
      }

      logStderr(`[server-request] ${method} (unsupported; rejecting)`);
      client.respondError(id, -32601, `Unsupported client request: ${method}`);
      return true;
    });
    const unsubNotif = client.onNotification((msg) => {
      const method = asString(msg["method"]);
      const params = msg["params"];
      if (method === null || !isRecord(params)) {
        return;
      }
      const notifThreadId = asString(params["threadId"]);
      if (notifThreadId !== null && notifThreadId !== threadId) {
        return;
      }

      switch (method) {
        case "turn/started": {
          logStderr("[turn.started]");
          break;
        }
        case "item/started": {
          const item = params["item"];
          if (isRecord(item) && item["type"] === "commandExecution") {
            const cmd = asString(item["command"]) ?? "";
            logStderr(`[command.started] ${cmd.slice(0, 120)}`);
          }
          break;
        }
        case "item/agentMessage/delta": {
          const itemId = asString(params["itemId"]) ?? "";
          const delta = asString(params["delta"]) ?? "";
          const chunks = deltasByItem.get(itemId);
          if (chunks !== undefined) {
            chunks.push(delta);
          } else {
            deltasByItem.set(itemId, [delta]);
          }
          break;
        }
        case "item/completed": {
          const item = params["item"];
          if (isRecord(item)) {
            itemCount += 1;
            const text = logAppServerCompletedItem(item);
            if (text !== null && text !== "") {
              finalResponse = text;
            }
            if (item["type"] === "agentMessage") {
              const asyncQs = parseAgentMessageQuestions(item["questions"]);
              for (const q of asyncQs) {
                collectedQuestions.push(q);
                logStderr(`[question] ${q.question}`);
              }
            }
          }
          break;
        }
        case "thread/tokenUsage/updated": {
          const parsedUsage = parseAppServerUsage(params["tokenUsage"]);
          if (parsedUsage !== null) {
            usage = parsedUsage;
          }
          break;
        }
        case "error": {
          logStderr(`[error] ${JSON.stringify(params)}`);
          break;
        }
        case "turn/completed": {
          const turn = params["turn"];
          if (!isRecord(turn)) {
            return;
          }
          const completedTurnId = asString(turn["id"]);
          if (
            expectedTurnId !== null &&
            completedTurnId !== null &&
            completedTurnId !== expectedTurnId
          ) {
            return;
          }
          const status = asString(turn["status"]) ?? "completed";
          if (usage !== null) {
            logStderr(
              `[turn.completed] status=${status} in=${usage.input_tokens} cached=${usage.cached_input_tokens} out=${usage.output_tokens}`,
            );
          } else {
            logStderr(`[turn.completed] status=${status}`);
          }
          if (status === "failed" && !pausedForUserInput) {
            const errObj = turn["error"];
            const errMsg = isRecord(errObj)
              ? (asString(errObj["message"]) ?? JSON.stringify(errObj))
              : "turn failed";
            rejectDone(new Error(errMsg));
          } else {
            completedStatus =
              status === "interrupted" ? "interrupted" : "completed";
            resolveDone();
          }
          break;
        }
        default: {
          break;
        }
      }
    });

    try {
      const turnParams: Record<string, unknown> = {
        threadId,
        input: userInput,
        cwd: options.cwd,
        approvalPolicy: LOCKED_APPROVAL_POLICY,
        approvalsReviewer: LOCKED_APPROVALS_REVIEWER,
      };
      if (options.model !== undefined) {
        turnParams["model"] = options.model;
      }
      if (options.effort !== undefined) {
        turnParams["effort"] = options.effort;
      }
      if (options.additionalDirs.length > 0) {
        turnParams["sandboxPolicy"] = {
          type: "workspaceWrite",
          writableRoots: [
            path.resolve(options.cwd),
            ...options.additionalDirs.map((d) => path.resolve(d)),
          ],
        };
      }

      const turnRes = await client.request("turn/start", turnParams);
      if (isRecord(turnRes)) {
        const turnObj = turnRes["turn"];
        expectedTurnId =
          (isRecord(turnObj) ? asString(turnObj["id"]) : null) ??
          asString(turnRes["turnId"]);
      }

      await donePromise;
    } finally {
      unsubNotif();
      unsubServerReq();
      unsubClose();
    }

    if (finalResponse === "" && deltasByItem.size > 0) {
      const lastChunks = Array.from(deltasByItem.values()).at(-1);
      if (lastChunks !== undefined) {
        finalResponse = lastChunks.join("");
      }
    }

    if (options.outPath !== undefined) {
      const absOut = path.resolve(options.outPath);
      await mkdir(path.dirname(absOut), { recursive: true });
      await writeFile(absOut, finalResponse, "utf8");
    }

    const needsInput = pausedForUserInput || collectedQuestions.length > 0;
    const outputStatus: "completed" | "needs_input" | "interrupted" = needsInput
      ? "needs_input"
      : completedStatus;

    return {
      delivery: "app-server",
      status: outputStatus,
      needsInput,
      questions: collectedQuestions,
      threadId,
      turnId: expectedTurnId,
      model: options.model ?? options.defaultModel,
      effort: options.effort ?? options.defaultEffort,
      cwd: options.cwd,
      permissions: {
        approvalPolicy: LOCKED_APPROVAL_POLICY,
        approvalsReviewer: LOCKED_APPROVALS_REVIEWER,
        sandbox: LOCKED_SANDBOX_MODE,
      },
      finalResponse,
      usage,
      itemCount,
      outPath: options.outPath !== undefined ? path.resolve(options.outPath) : null,
    };
  } finally {
    client.close();
  }
}

function parseExecUsage(raw: unknown): Usage | null {
  if (!isRecord(raw)) {
    return null;
  }
  const inputTokens = asNumber(raw["input_tokens"]);
  const cachedTokens = asNumber(raw["cached_input_tokens"]);
  const outputTokens = asNumber(raw["output_tokens"]);
  if (inputTokens === null || cachedTokens === null || outputTokens === null) {
    return null;
  }
  return {
    input_tokens: inputTokens,
    cached_input_tokens: cachedTokens,
    cache_write_input_tokens: asNumber(raw["cache_write_input_tokens"]) ?? 0,
    output_tokens: outputTokens,
    reasoning_output_tokens: asNumber(raw["reasoning_output_tokens"]) ?? 0,
  };
}

function logExecCompletedItem(item: Record<string, unknown>): string | null {
  const itemType = asString(item["type"]);
  switch (itemType) {
    case "agent_message": {
      const text = asString(item["text"]) ?? "";
      logStderr(`[agent_message] ${text.replace(/\s+/g, " ").slice(0, 120)}`);
      return text;
    }
    case "command_execution": {
      const cmd = asString(item["command"]) ?? "";
      const exitCode = asNumber(item["exit_code"]);
      const status = asString(item["status"]) ?? "";
      logStderr(
        `[command exit=${exitCode === null ? "?" : String(exitCode)} status=${status}] ${cmd.slice(0, 120)}`,
      );
      return null;
    }
    case "error": {
      logStderr(`[item_error] ${asString(item["message"]) ?? ""}`);
      return null;
    }
    default: {
      return null;
    }
  }
}

async function runCodexExec(
  cmdArgs: readonly string[],
  cwd: string,
  stdinPrompt: string,
): Promise<ExecRunResult> {
  const codexCmd = resolveCodexCommand();
  const child = spawn(
    codexCmd.executable,
    [...codexCmd.prefixArgs, ...cmdArgs],
    {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

  const stderrChunks: Buffer[] = [];
  child.stderr.on("data", (d: Buffer) => stderrChunks.push(d));

  const exitPromise = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });

  child.stdin.write(stdinPrompt, "utf8");
  child.stdin.end();

  let threadId: string | null = null;
  let finalResponse = "";
  let usage: Usage | null = null;
  let itemCount = 0;
  let failureMessage: string | null = null;

  const rl = readline.createInterface({
    input: child.stdout,
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (line.trim() === "") {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) {
      continue;
    }

    const eventType = asString(parsed["type"]);
    switch (eventType) {
      case "thread.started": {
        const id = asString(parsed["thread_id"]);
        if (id !== null) {
          threadId = id;
          logStderr(`[thread.started] thread_id=${id}`);
        }
        break;
      }
      case "turn.started": {
        logStderr("[turn.started]");
        break;
      }
      case "item.completed": {
        const item = parsed["item"];
        if (isRecord(item)) {
          itemCount += 1;
          const agentText = logExecCompletedItem(item);
          if (agentText !== null) {
            finalResponse = agentText;
          }
        }
        break;
      }
      case "turn.completed": {
        const parsedUsage = parseExecUsage(parsed["usage"]);
        if (parsedUsage !== null) {
          usage = parsedUsage;
          logStderr(
            `[turn.completed] in=${parsedUsage.input_tokens} cached=${parsedUsage.cached_input_tokens} out=${parsedUsage.output_tokens}`,
          );
        }
        break;
      }
      case "turn.failed": {
        const errObj = parsed["error"];
        const msg = isRecord(errObj)
          ? (asString(errObj["message"]) ?? "turn failed")
          : "turn failed";
        failureMessage = msg;
        logStderr(`[turn.failed] ${msg}`);
        break;
      }
      case "error": {
        const msg = asString(parsed["message"]) ?? "codex error";
        failureMessage = msg;
        logStderr(`[error] ${msg}`);
        break;
      }
      default: {
        break;
      }
    }
  }

  const exitCode = await exitPromise;
  const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();

  return {
    exitCode,
    stderrText,
    threadId,
    finalResponse,
    usage,
    itemCount,
    failureMessage,
  };
}

async function startCodexThread(
  args: CliArgs,
  prompt: string,
): Promise<AppServerBridgeOutput> {
  const defaults = validateModelAndEffort(args.model, args.effort);
  return runAppServerTurn({
    mode: "start",
    cwd: args.cwd,
    prompt,
    images: args.images,
    additionalDirs: args.additionalDirs,
    defaultModel: defaults.model,
    defaultEffort: defaults.effort,
    ...(args.model !== undefined ? { model: args.model } : {}),
    ...(args.effort !== undefined ? { effort: args.effort } : {}),
    ...(args.outPath !== undefined ? { outPath: args.outPath } : {}),
  });
}

async function resumeCodexThread(
  args: CliArgs,
  prompt: string,
): Promise<AppServerBridgeOutput> {
  const resolved = resolveSingleThread({
    ...(args.threadId !== undefined ? { threadId: args.threadId } : {}),
    ...(args.query !== undefined ? { query: args.query } : {}),
    ...(args.cwdFilter !== undefined ? { cwd: args.cwdFilter } : {}),
  });

  const defaults = validateModelAndEffort(
    args.model ?? resolved.model ?? undefined,
    args.effort,
  );
  const effectiveCwd =
    args.cwdFilter !== undefined && args.cwdFilter.trim() !== ""
      ? args.cwdFilter
      : resolved.cwd !== ""
        ? resolved.cwd
        : args.cwd;

  return runAppServerTurn({
    mode: "resume",
    threadId: resolved.threadId,
    cwd: effectiveCwd,
    prompt,
    images: args.images,
    additionalDirs: args.additionalDirs,
    defaultModel: resolved.model ?? defaults.model,
    defaultEffort: defaults.effort,
    ...(args.model !== undefined ? { model: args.model } : {}),
    ...(args.effort !== undefined ? { effort: args.effort } : {}),
    ...(args.outPath !== undefined ? { outPath: args.outPath } : {}),
  });
}

async function sideCodexThread(
  args: CliArgs,
  prompt: string,
): Promise<SideBridgeOutput> {
  if (prompt.trim() === "" && args.images.length === 0) {
    throw new Error("A non-empty prompt or at least one image is required.");
  }

  const resolved = resolveSingleThread({
    ...(args.threadId !== undefined ? { threadId: args.threadId } : {}),
    ...(args.query !== undefined ? { query: args.query } : {}),
    ...(args.cwdFilter !== undefined ? { cwd: args.cwdFilter } : {}),
  });

  const defaults = validateModelAndEffort(
    args.model ?? resolved.model ?? undefined,
    args.effort,
  );
  const effectiveCwd =
    args.cwdFilter !== undefined && args.cwdFilter.trim() !== ""
      ? args.cwdFilter
      : resolved.cwd !== ""
        ? resolved.cwd
        : args.cwd;

  const cmdArgs: string[] = [
    "-s",
    "read-only",
    "-a",
    "never",
    "exec",
    "fork",
    "--ephemeral",
    "--json",
  ];
  if (args.skipGitRepoCheck) {
    cmdArgs.push("--skip-git-repo-check");
  }
  if (args.model !== undefined) {
    cmdArgs.push("-m", args.model);
  }
  if (args.effort !== undefined) {
    cmdArgs.push("-c", `model_reasoning_effort="${args.effort}"`);
  }
  for (const img of args.images) {
    cmdArgs.push("-i", path.resolve(img));
  }
  if (args.outPath !== undefined) {
    const absOut = path.resolve(args.outPath);
    await mkdir(path.dirname(absOut), { recursive: true });
    cmdArgs.push("-o", absOut);
  }
  cmdArgs.push(resolved.threadId, "-");

  const result = await runCodexExec(cmdArgs, effectiveCwd, prompt);
  if (result.failureMessage !== null) {
    throw new Error(result.failureMessage);
  }
  if (result.exitCode !== 0) {
    throw new Error(
      `codex exec fork --ephemeral exited with code ${result.exitCode}: ${result.stderrText}`,
    );
  }

  if (args.outPath !== undefined && result.finalResponse !== "") {
    const absOut = path.resolve(args.outPath);
    if (!existsSync(absOut)) {
      await mkdir(path.dirname(absOut), { recursive: true });
      await writeFile(absOut, result.finalResponse, "utf8");
    }
  }

  return {
    delivery: "side",
    sourceThreadId: resolved.threadId,
    model: args.model ?? resolved.model ?? defaults.model,
    effort: args.effort ?? defaults.effort,
    cwd: effectiveCwd,
    permissionFlag: "read-only",
    ephemeral: true,
    finalResponse: result.finalResponse,
    usage: result.usage,
    itemCount: result.itemCount,
    outPath: args.outPath !== undefined ? path.resolve(args.outPath) : null,
  };
}

function printUsage(): void {
  const usageText = [
    "Usage:",
    "  codex-bridge start [options]",
    "  codex-bridge resume (--thread-id <id> | --query <text>) [options]",
    "  codex-bridge side (--thread-id <id> | --query <text>) [options]",
    "  codex-bridge list [--query <text>] [--cwd <dir>] [--limit <n>] [--include-archived]",
    "  codex-bridge history (--thread-id <id> | --query <text>) [--limit <n>] [--max-chars <n>]",
    "  codex-bridge models [--all]",
    "",
    "Options:",
    "  --thread-id <id>         Codex thread UUID (or unique prefix)",
    "  --query <text>           Search/match thread by title, preview, or ID",
    "  --cwd <dir>              Working directory / filter (default: current dir)",
    "  --model <name>           Optional model override (default: inherited from ~/.codex/config.toml)",
    "  --effort <level>         Optional reasoning effort override (default: inherited from ~/.codex/config.toml)",
    "  --prompt <text>          Prompt text, or '-' to read from stdin",
    "  --prompt-file <path>     Read prompt text from a UTF-8 file",
    "  --image <path>           Attach local image (repeatable, start/resume/side)",
    "  --add-dir <dir>          Additional writable directory (repeatable, start/resume)",
    "  --out <path>             Write final assistant message to a file",
    `  --limit <n>              Result limit (list default: ${DEFAULT_LIST_LIMIT}, history default: ${DEFAULT_HISTORY_LIMIT})`,
    `  --max-chars <n>          Per-message max chars in history (default: ${DEFAULT_MAX_CHARS}, 0=unlimited)`,
    "  --include-archived       Include archived threads in list",
    "  --all                    Include hidden/internal models in models output",
    "  --no-skip-git-repo-check Require a trusted git repository (side only)",
    "  -h, --help               Show this help message",
    "",
    "Locked permissions (cannot be overridden):",
    "  start/resume (app-server): on-request + auto_review + workspace-write",
    "  side (ephemeral fork): -s read-only -a never --ephemeral",
  ].join("\n");
  logStderr(usageText);
}

function requireOptionValue(
  argv: readonly string[],
  index: number,
  flag: string,
): string {
  const value = argv[index + 1];
  if (value === undefined) {
    throw new Error(`Missing value for option ${flag}`);
  }
  return value;
}

function parseNonNegativeInt(raw: string, flag: string): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0 || String(parsed) !== raw.trim()) {
    throw new Error(`Invalid integer for ${flag}: "${raw}"`);
  }
  return parsed;
}

function parseArgs(argv: readonly string[]): CliArgs {
  if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
    printUsage();
    process.exit(argv.length === 0 ? 1 : 0);
  }

  const rawCommand = argv[0];
  if (
    rawCommand !== "start" &&
    rawCommand !== "resume" &&
    rawCommand !== "side" &&
    rawCommand !== "list" &&
    rawCommand !== "history" &&
    rawCommand !== "models"
  ) {
    throw new Error(
      `Unknown command "${rawCommand ?? ""}". Expected "start", "resume", "side", "list", "history", or "models".`,
    );
  }

  let threadId: string | undefined;
  let query: string | undefined;
  let cwd = process.cwd();
  let cwdFilter: string | undefined;
  let model: string | undefined;
  let effort: string | undefined;
  let skipGitRepoCheck = true;
  let includeArchived = false;
  let includeHidden = false;
  let limit: number | undefined;
  let maxChars = DEFAULT_MAX_CHARS;
  let prompt: string | undefined;
  let promptFile: string | undefined;
  let outPath: string | undefined;
  const images: string[] = [];
  const additionalDirs: string[] = [];

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    switch (arg) {
      case "--thread-id": {
        threadId = requireOptionValue(argv, i, arg);
        i += 1;
        break;
      }
      case "--query": {
        query = requireOptionValue(argv, i, arg);
        i += 1;
        break;
      }
      case "--cwd": {
        const val = requireOptionValue(argv, i, arg);
        cwd = val;
        cwdFilter = val;
        i += 1;
        break;
      }
      case "--model": {
        model = requireOptionValue(argv, i, arg);
        i += 1;
        break;
      }
      case "--effort": {
        effort = requireOptionValue(argv, i, arg);
        i += 1;
        break;
      }
      case "--thread-source": {
        // Accepted for backwards compatibility; app-server threads are interactive natively.
        requireOptionValue(argv, i, arg);
        i += 1;
        break;
      }
      case "--prompt": {
        prompt = requireOptionValue(argv, i, arg);
        i += 1;
        break;
      }
      case "--prompt-file": {
        promptFile = requireOptionValue(argv, i, arg);
        i += 1;
        break;
      }
      case "--image": {
        images.push(requireOptionValue(argv, i, arg));
        i += 1;
        break;
      }
      case "--add-dir": {
        additionalDirs.push(requireOptionValue(argv, i, arg));
        i += 1;
        break;
      }
      case "--out": {
        outPath = requireOptionValue(argv, i, arg);
        i += 1;
        break;
      }
      case "--limit": {
        limit = parseNonNegativeInt(requireOptionValue(argv, i, arg), arg);
        i += 1;
        break;
      }
      case "--max-chars": {
        maxChars = parseNonNegativeInt(requireOptionValue(argv, i, arg), arg);
        i += 1;
        break;
      }
      case "--include-archived": {
        includeArchived = true;
        break;
      }
      case "--all": {
        includeHidden = true;
        break;
      }
      case "--no-skip-git-repo-check": {
        skipGitRepoCheck = false;
        break;
      }
      default: {
        throw new Error(`Unknown option: ${arg}`);
      }
    }
  }

  return {
    command: rawCommand,
    cwd,
    skipGitRepoCheck,
    includeArchived,
    includeHidden,
    maxChars,
    images,
    additionalDirs,
    ...(threadId !== undefined ? { threadId } : {}),
    ...(query !== undefined ? { query } : {}),
    ...(cwdFilter !== undefined ? { cwdFilter } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(promptFile !== undefined ? { promptFile } : {}),
    ...(outPath !== undefined ? { outPath } : {}),
  };
}

async function readStdinUtf8(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    if (typeof chunk === "string") {
      chunks.push(Buffer.from(chunk, "utf8"));
    } else if (chunk instanceof Uint8Array) {
      chunks.push(Buffer.from(chunk));
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function resolvePromptText(args: CliArgs): Promise<string> {
  if (args.promptFile !== undefined) {
    return readFile(args.promptFile, "utf8");
  }
  if (args.prompt === "-") {
    return readStdinUtf8();
  }
  return args.prompt ?? "";
}

async function run(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  let output: unknown;

  switch (args.command) {
    case "models": {
      output = listCodexModels(args.includeHidden);
      break;
    }
    case "list": {
      output = listCodexThreads({
        includeArchived: args.includeArchived,
        ...(args.query !== undefined ? { query: args.query } : {}),
        ...(args.threadId !== undefined ? { threadId: args.threadId } : {}),
        ...(args.cwdFilter !== undefined ? { cwd: args.cwdFilter } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      });
      break;
    }
    case "history": {
      output = await readCodexHistory(args);
      break;
    }
    case "start": {
      const prompt = await resolvePromptText(args);
      output = await startCodexThread(args, prompt);
      break;
    }
    case "resume": {
      const prompt = await resolvePromptText(args);
      output = await resumeCodexThread(args, prompt);
      break;
    }
    case "side": {
      const prompt = await resolvePromptText(args);
      output = await sideCodexThread(args, prompt);
      break;
    }
  }

  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  return 0;
}

run()
  .then((code) => {
    process.exit(code);
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    logStderr(`[fatal] ${message}`);
    process.exit(1);
  });
