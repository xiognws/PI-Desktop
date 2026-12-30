/**
 * Local transcript adapters. Each adapter emits only normalized usage metadata.
 * Parsed records are discarded immediately and never enter the plugin snapshot.
 */

const { existsSync, readdirSync, readFileSync, statSync } = require("node:fs");
const { open: openFile } = require("node:fs/promises");
const path = require("node:path");

/**
 * Per-file scan cache.
 *
 * A scan parses every usage-bearing transcript in full, which on a working
 * install is a gigabyte of JSONL read and re-parsed on every rescan. The watch
 * fires far more often than that can finish, so the plugin used to spend its
 * whole life inside one unfinished scan.
 *
 * A transcript is append-only, so a file that only grew since the last read
 * only needs its tail parsed. Entries are keyed by absolute path and remember
 * the exact byte offset consumed plus how many bytes and what mtime the file
 * had, so:
 *
 *   - identical size+mtime → nothing to read at all;
 *   - larger size, newer mtime → read from the consumed offset to the end;
 *   - smaller size or an older mtime → the file was rewritten; read it again.
 *
 * `state` keeps whatever the adapter's parser needs from the part of the file
 * that is no longer read again (Codex learns its model from the header lines).
 */
const scanCache = new Map();
let cacheDirty = false;

/** Bytes read per chunk while walking a transcript. */
const READ_CHUNK_BYTES = 1024 * 1024;

function cacheStamp(stat) {
  return { size: stat.size, mtimeMs: stat.mtimeMs };
}

function emptyEntry(sourceId, stamp, offset, state) {
  return {
    sourceId,
    size: stamp.size,
    mtimeMs: stamp.mtimeMs,
    offset,
    state: state ?? null,
    events: [],
    usageMessages: 0,
    malformedLines: 0,
  };
}

const SOURCE_LABELS = {
  "nubo-desktop": "Nubo",
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
};

function number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

function field(object, ...names) {
  for (const name of names) {
    if (object?.[name] != null) return object[name];
  }
  return 0;
}

function toTokens(usage) {
  if (!usage || typeof usage !== "object") return null;
  const input = number(field(usage, "inputTokens", "input_tokens", "input"));
  const output = number(field(usage, "outputTokens", "output_tokens", "output"));
  const cacheRead = number(field(usage, "cacheReadTokens", "cache_read_input_tokens", "cached_input_tokens", "cacheRead"));
  const cacheWrite = number(field(usage, "cacheWriteTokens", "cache_creation_input_tokens", "cache_write_input_tokens", "cacheWrite"));
  const reasoning = number(field(usage, "reasoningTokens", "reasoning_output_tokens", "reasoning"));
  const total = number(field(usage, "totalTokens", "total_tokens", "total"));
  if (!input && !output && !cacheRead && !cacheWrite && !reasoning && !total) return null;
  return { input, output, cacheRead, cacheWrite, reasoning, total: total || input + output + cacheRead + cacheWrite + reasoning };
}

function sourceLabel(sourceId) {
  return SOURCE_LABELS[sourceId] || sourceId;
}

/**
 * Progress sink. Adapters report how many files they will read and tick once per
 * file, so a caller can show a determinate bar instead of a spinner that lies.
 */
function noopProgress() {
  return { addTotal() {}, tick() {} };
}

function diagnostics(sourceId) {
  return { sourceId, filesScanned: 0, filesSkipped: 0, malformedLines: 0, usageMessages: 0 };
}

function listFiles(root, suffix, recursive = true) {
  if (!existsSync(root)) return [];
  const files = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const candidate = path.join(directory, entry.name);
      if (entry.isFile() && entry.name.endsWith(suffix)) files.push(candidate);
      else if (recursive && entry.isDirectory()) visit(candidate);
    }
  };
  visit(root);
  return files.sort();
}

/**
 * Feed every complete line of `file` from `start` up to `limit` (the size the
 * caller stat-ed) through `onLine`, and return the byte offset just past the
 * last complete line.
 *
 * The walk is byte-based rather than readline-based because the caller needs an
 * exact resume offset: a transcript that is being appended to ends mid-line,
 * and those trailing bytes must stay unconsumed so the next scan reads the
 * whole line. A 0x0A byte cannot occur inside a multi-byte UTF-8 sequence, so
 * splitting on it is encoding-safe.
 */
async function readJsonlTail(file, start, limit, onLine) {
  const handle = await openFile(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let position = start;
    let consumed = start;
    let carry = Buffer.alloc(0);
    while (position < limit) {
      const want = Math.min(buffer.length, limit - position);
      const { bytesRead } = await handle.read(buffer, 0, want, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      const chunk = carry.length ? Buffer.concat([carry, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead);
      let lineStart = 0;
      for (let newline = chunk.indexOf(0x0a); newline !== -1; newline = chunk.indexOf(0x0a, lineStart)) {
        const text = chunk.subarray(lineStart, newline).toString("utf8").replace(/\r$/, "");
        onLine(text);
        lineStart = newline + 1;
      }
      carry = Buffer.from(chunk.subarray(lineStart));
      consumed = position - carry.length;
    }
    // A file that legitimately ends without a newline still yields its last
    // record. A line that does not parse is an append still in flight, so the
    // offset stays before it and the next scan sees the finished line.
    const tail = carry.toString("utf8").trim();
    if (tail) {
      try {
        JSON.parse(tail);
        onLine(tail);
        consumed = position;
        carry = Buffer.alloc(0);
      } catch {
        /* partial append: leave it for next time */
      }
    }
    return consumed;
  } finally {
    await handle.close();
  }
}

async function scanJsonl(root, sourceId, acceptFile, createParser, progress = noopProgress()) {
  const result = { events: [], diagnostics: diagnostics(sourceId) };
  let files;
  try {
    files = listFiles(root, ".jsonl");
  } catch {
    result.diagnostics.filesSkipped += 1;
    return result;
  }
  // Filter before announcing the total so the bar cannot exceed 100%.
  const planned = acceptFile ? files.filter((file) => acceptFile(file)) : files;
  progress.addTotal(planned.length);
  const plannedSet = new Set(planned);
  for (const file of planned) {
    try {
      const stat = statSync(file);
      const stamp = cacheStamp(stat);
      const cached = scanCache.get(file);
      const unchanged = cached && cached.size === stamp.size && cached.mtimeMs === stamp.mtimeMs;
      if (unchanged) {
        for (const item of cached.events) result.events.push(item);
        result.diagnostics.usageMessages += cached.usageMessages;
        result.diagnostics.malformedLines += cached.malformedLines;
        result.diagnostics.filesScanned += 1;
        continue;
      }
      // Append-only growth: previous bytes were already parsed and only the new
      // tail is read. Anything else (a rewrite, a truncated file) re-reads.
      const canAppend = Boolean(
        cached && stamp.size > cached.offset && stamp.mtimeMs >= cached.mtimeMs && cached.offset === cached.size,
      );
      const parser = createParser(file, canAppend ? { ...(cached.state ?? {}) } : undefined);
      const entry = canAppend
        ? { ...cached, events: cached.events.slice() }
        : emptyEntry(sourceId, stamp, 0, parser.state ?? null);
      const startOffset = canAppend ? cached.offset : 0;
      const consumed = await readJsonlTail(file, startOffset, stamp.size, (line) => {
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          entry.malformedLines += 1;
          return;
        }
        const event = parser.parse(record);
        if (!event) return;
        entry.events.push(event);
        entry.usageMessages += 1;
      });
      entry.sourceId = sourceId;
      entry.size = stamp.size;
      entry.mtimeMs = stamp.mtimeMs;
      entry.offset = consumed;
      entry.state = parser.state ?? null;
      scanCache.set(file, entry);
      cacheDirty = true;
      for (const item of entry.events) result.events.push(item);
      result.diagnostics.usageMessages += entry.usageMessages;
      result.diagnostics.malformedLines += entry.malformedLines;
      result.diagnostics.filesScanned += 1;
    } catch {
      result.diagnostics.filesSkipped += 1;
    } finally {
      // In a finally so that any future early exit still counts the file.
      progress.tick();
    }
  }
  // A transcript that disappeared must not keep its cached events alive.
  for (const key of scanCache.keys()) {
    if (key.startsWith(root) && !plannedSet.has(key)) scanCache.delete(key);
  }
  return result;
}

function event(sourceId, sessionId, timestamp, modelId, providerId, tokens) {
  if (!tokens || Number.isNaN(timestamp)) return null;
  const id = String(sessionId || "unknown");
  return {
    sourceId,
    sessionId: `${sourceId}:${id}`,
    timestamp,
    modelId: String(modelId || "Unknown model"),
    providerId: String(providerId || "Unknown provider"),
    tokens,
  };
}

function scanPiTranscriptDirectory(root, progress) {
  return scanJsonl(
    root,
    "nubo-desktop",
    (file) => {
      const name = path.basename(file);
      return !name.endsWith(".revisions.jsonl") && !name.startsWith("import-codex-") && !name.startsWith("import-claude-code-");
    },
    (file) => ({
      state: null,
      parse: (record) => {
        if (record?.type !== "message" || record?.role !== "assistant") return null;
        return event(
          "nubo-desktop",
          path.basename(file, ".jsonl"),
          Date.parse(record.createdAt || ""),
          record.meta?.modelId,
          record.meta?.providerId,
          toTokens(record.meta?.usage),
        );
      },
    }),
    progress,
  );
}

function scanClaudeCodeDirectory(root, progress) {
  return scanJsonl(root, "claude-code", null, (file) => ({
    state: null,
    parse: (record) => {
      if (record?.type !== "assistant") return null;
      return event(
        "claude-code",
        record.sessionId || record.session_id || path.basename(file, ".jsonl"),
        Date.parse(record.timestamp || ""),
        record.message?.model,
        "anthropic",
        toTokens(record.message?.usage),
      );
    },
  }), progress);
}

function scanCodexDirectory(root, progress) {
  return scanJsonl(root, "codex", null, (file, seed) => {
    // The model and provider arrive on header records at the top of the file,
    // so a resume that starts past them needs the state the earlier pass kept.
    const state = {
      sessionId: path.basename(file, ".jsonl"),
      modelId: "Unknown model",
      providerId: "openai",
      ...(seed || {}),
    };
    return {
      state,
      parse: (record) => {
        if (record?.type === "turn_context") {
          state.modelId = record.payload?.model || state.modelId;
          return null;
        }
        if (record?.type === "session_meta") {
          state.sessionId = record.payload?.id || state.sessionId;
          state.providerId = record.payload?.model_provider || state.providerId;
          return null;
        }
        if (record?.type !== "event_msg" || record.payload?.type !== "token_count") return null;
        return event(
          "codex",
          state.sessionId,
          Date.parse(record.timestamp || ""),
          state.modelId,
          state.providerId,
          toTokens(record.payload?.info?.last_token_usage),
        );
      },
    };
  }, progress);
}

function scanOpenCodeDirectory(root, progress = noopProgress()) {
  const result = { events: [], diagnostics: diagnostics("opencode") };
  let files;
  try {
    files = listFiles(root, ".json");
  } catch {
    result.diagnostics.filesSkipped += 1;
    return result;
  }
  progress.addTotal(files.length);
  for (const file of files) {
    try {
      const record = JSON.parse(readFileSync(file, "utf8"));
      // Every file counts towards progress, including the ones that carry no
      // assistant usage — otherwise the bar can never reach its own total.
      if (record?.role === "assistant") {
        const tokens = toTokens({
          input: record.tokens?.input,
          output: record.tokens?.output,
          reasoning: record.tokens?.reasoning,
          cacheRead: record.tokens?.cache?.read,
          cacheWrite: record.tokens?.cache?.write,
        });
        const scanned = event(
          "opencode",
          record.sessionID || record.sessionId || path.basename(path.dirname(file)),
          Date.parse(record.time?.completed || record.time?.created || ""),
          record.modelID,
          record.providerID,
          tokens,
        );
        result.diagnostics.filesScanned += 1;
        if (scanned) {
          result.events.push(scanned);
          result.diagnostics.usageMessages += 1;
        }
      }
    } catch {
      result.diagnostics.filesSkipped += 1;
    } finally {
      progress.tick();
    }
  }
  return result;
}

const TOKEN_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "reasoning", "total"];

function emptyTokenBag() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 };
}

function addTokens(left, right) {
  const out = emptyTokenBag();
  for (const key of TOKEN_FIELDS) out[key] = (left?.[key] || 0) + (right?.[key] || 0);
  return out;
}

function remainderTokens(turn, jsonl) {
  const out = emptyTokenBag();
  for (const key of TOKEN_FIELDS) {
    if (key === "total") continue;
    out[key] = Math.max(0, (turn?.[key] || 0) - (jsonl?.[key] || 0));
  }
  out.total = out.input + out.output + out.cacheRead + out.cacheWrite + out.reasoning;
  const totalGap = Math.max(0, (turn?.total || 0) - (jsonl?.total || 0));
  if (out.total === 0 && totalGap > 0) {
    out.input = totalGap;
    out.total = totalGap;
  }
  return out;
}

function localDayKey(timestamp) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return null;
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/**
 * Fold host completed-turn totals into the Nubo JSONL scan.
 *
 * Transcript assistant rows stay the model/provider ranking. When a durable
 * turn's total exceeds those rows (subagent spend that never landed on
 * `message.usage`), emit one remainder event. When JSONL has nothing for that
 * session-day, use the turn rows as-is so a missing transcript still counts.
 */
function mergePiDesktopTurnRemainder(jsonlResult, turnEvents) {
  const events = Array.isArray(jsonlResult?.events) ? jsonlResult.events.slice() : [];
  const diagnostics = jsonlResult?.diagnostics || diagnostics("nubo-desktop");
  const jsonlByKey = new Map();
  for (const item of events) {
    const day = localDayKey(item.timestamp);
    if (!day || !item.sessionId) continue;
    const key = `${day}|${item.sessionId}`;
    jsonlByKey.set(key, addTokens(jsonlByKey.get(key), item.tokens));
  }
  const turnByKey = new Map();
  for (const item of turnEvents || []) {
    const day = localDayKey(item.timestamp);
    if (!day || !item.sessionId) continue;
    const key = `${day}|${item.sessionId}`;
    const prev = turnByKey.get(key);
    if (prev) {
      prev.tokens = addTokens(prev.tokens, item.tokens);
      prev.timestamp = Math.max(prev.timestamp, item.timestamp);
    } else {
      turnByKey.set(key, {
        sourceId: "nubo-desktop",
        sessionId: item.sessionId,
        timestamp: item.timestamp,
        modelId: item.modelId || "Unknown model",
        providerId: item.providerId || "Unknown provider",
        tokens: addTokens(emptyTokenBag(), item.tokens),
      });
    }
  }
  const extras = [];
  for (const [key, turn] of turnByKey) {
    if (!jsonlByKey.has(key)) {
      extras.push(turn);
      continue;
    }
    const rem = remainderTokens(turn.tokens, jsonlByKey.get(key));
    if (!rem.total) continue;
    extras.push({
      ...turn,
      modelId: "Subagent",
      tokens: rem,
    });
  }
  return {
    events: events.concat(extras),
    diagnostics: {
      ...diagnostics,
      usageMessages: (diagnostics.usageMessages || 0) + extras.length,
    },
  };
}

function mergeResults(results) {
  const sources = results.map((result) => result.diagnostics);
  return {
    events: results.flatMap((result) => result.events),
    diagnostics: {
      filesScanned: sources.reduce((sum, item) => sum + item.filesScanned, 0),
      filesSkipped: sources.reduce((sum, item) => sum + item.filesSkipped, 0),
      malformedLines: sources.reduce((sum, item) => sum + item.malformedLines, 0),
      usageMessages: sources.reduce((sum, item) => sum + item.usageMessages, 0),
      sources,
    },
  };
}

/* ------------------------------------------------------- scan cache index */

/**
 * The cache survives a restart through a small index file the plugin keeps in
 * its own data directory. Without it, every app start would re-parse every
 * transcript before the dashboard could show a number.
 *
 * Events are stored as positional tuples: an event is ten scalars, and at a few
 * tens of thousands of them per install the field names would dominate the file.
 */
const INDEX_VERSION = 1;

function encodeEvent(item) {
  return [
    item.sourceId,
    item.sessionId,
    item.timestamp,
    item.modelId,
    item.providerId,
    item.tokens.input,
    item.tokens.output,
    item.tokens.cacheRead,
    item.tokens.cacheWrite,
    item.tokens.reasoning,
    item.tokens.total,
  ];
}

function decodeEvent(row) {
  if (!Array.isArray(row) || row.length < 11) return null;
  return {
    sourceId: String(row[0]),
    sessionId: String(row[1]),
    timestamp: Number(row[2]),
    modelId: String(row[3]),
    providerId: String(row[4]),
    tokens: {
      input: number(row[5]),
      output: number(row[6]),
      cacheRead: number(row[7]),
      cacheWrite: number(row[8]),
      reasoning: number(row[9]),
      total: number(row[10]),
    },
  };
}

/** Serializable snapshot, or null when this process has read nothing new. */
function snapshotScanCache() {
  if (!cacheDirty) return null;
  const files = [];
  for (const [file, entry] of scanCache) {
    files.push({
      file,
      sourceId: entry.sourceId,
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      offset: entry.offset,
      state: entry.state,
      usageMessages: entry.usageMessages,
      malformedLines: entry.malformedLines,
      events: entry.events.map(encodeEvent),
    });
  }
  cacheDirty = false;
  return { version: INDEX_VERSION, files };
}

/** Restore a snapshot written by an earlier process. Unknown shapes are ignored. */
function hydrateScanCache(snapshot) {
  if (!snapshot || snapshot.version !== INDEX_VERSION || !Array.isArray(snapshot.files)) return 0;
  let restored = 0;
  for (const item of snapshot.files) {
    if (typeof item?.file !== "string") continue;
    const events = Array.isArray(item.events) ? item.events.map(decodeEvent).filter(Boolean) : [];
    if (!events.length) continue;
    scanCache.set(item.file, {
      sourceId: String(item.sourceId ?? "nubo-desktop"),
      size: number(item.size),
      mtimeMs: number(item.mtimeMs),
      offset: number(item.offset),
      state: item.state && typeof item.state === "object" ? item.state : null,
      events,
      usageMessages: number(item.usageMessages) || events.length,
      malformedLines: number(item.malformedLines),
    });
    restored += 1;
  }
  return restored;
}

function resetScanCache() {
  scanCache.clear();
  cacheDirty = false;
}

module.exports = {
  hydrateScanCache,
  mergePiDesktopTurnRemainder,
  mergeResults,
  noopProgress,
  resetScanCache,
  scanClaudeCodeDirectory,
  scanCodexDirectory,
  scanOpenCodeDirectory,
  scanPiTranscriptDirectory,
  snapshotScanCache,
  sourceLabel,
  toTokens,
};
