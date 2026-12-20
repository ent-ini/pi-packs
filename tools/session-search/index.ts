//
// Session Search — поиск по чатам текущего сотрудника.
//
// Сканирует ~/.pi/agent/sessions/ рекурсивно (по всем .jsonl), индексирует
// поле session_info.name и mtime файла, и умеет:
//   - list  — отфильтровать чаты по подстроке в названии и по времени
//   - read  — прочитать начало (или середину) выбранного чата
//
// Полезно когда нужно вспомнить «в каком чате я это обсуждал».
// (NB: JSDoc-комменты тут не используем — jiti путает `**/` в glob-паттерне
// и закрывает блок раньше времени, что даёт ParseError при загрузке.)
//

import { Type } from "typebox";
import {
  constants,
  closeSync,
  createReadStream,
  fstatSync,
  openSync,
  statSync,
  readFileSync,
  readdirSync,
  lstatSync,
} from "node:fs";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";

const SESSIONS_ROOT = join(homedir(), ".pi", "agent", "sessions");
const INDEX_PATH = join(homedir(), ".pi", "agent", "pi-web-session-index.json");
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 500;
const DEFAULT_READ_LINES = 30;
const MAX_READ_LINES = 200;
const RECORDS_CACHE_TTL_MS = 30_000;
const INDEX_PATH_TTL_MS = 5_000;

// Каталог сессий может быть огромным (~1100 файлов, некоторые 30+ МБ).
// Раньше мы читали ВСЕ jsonl при каждом вызове list — ~5 секунд.
// pi-web-session-index.json уже содержит name/modified/created/firstMessage
// для всех актуальных сессий и обновляется при каждой активности. Берём оттуда
// и читаем jsonl только для свежих сессий, которых ещё нет в индексе.
type IndexInfo = {
  name?: string;
  firstMessage?: string;
  created?: string;
  modified?: string;
  messageCount?: number;
  cwd?: string;
  id?: string;
};
type IndexEntry = { fp?: { size: number; mtimeMs: number }; info?: IndexInfo };

const cache: {
  records?: { records: SessionRecord[]; builtAt: number; filesFp: Map<string, { size: number; mtimeMs: number }> };
  mtime?: number;
  loadedAt?: number;
  index?: Map<string, IndexEntry>;
} = {};

function loadIndexFresh(): Map<string, IndexEntry> {
  let st;
  try {
    st = statSync(INDEX_PATH);
  } catch {
    return new Map();
  }
  const mtimeMs = st.mtimeMs;
  const now = Date.now();
  if (cache.mtime === mtimeMs && cache.loadedAt !== undefined && now - cache.loadedAt < INDEX_PATH_TTL_MS)
    return cache.index ?? new Map();
  let raw: string;
  try {
    raw = readFileSync(INDEX_PATH, "utf8");
  } catch {
    return new Map();
  }
  let parsed: { entries?: Record<string, IndexEntry> };
  try {
    parsed = JSON.parse(raw);
  } catch {
    return new Map();
  }
  const map = new Map<string, IndexEntry>();
  for (const [path, entry] of Object.entries(parsed.entries ?? {})) {
    map.set(path, entry);
  }
  cache.index = map;
  cache.mtime = mtimeMs;
  cache.loadedAt = now;
  return map;
}

type SessionRecord = {
  file: string; // absolute path
  relPath: string; // path relative to SESSIONS_ROOT
  name: string; // session_info.name, or "" if unnamed
  mtimeMs: number; // file mtime in ms
  sizeBytes: number; // file size
  lineCount: number; // number of JSONL lines (approximate; capped)
  firstTimestamp?: string; // timestamp of first session_info line
  // Из индекса (для быстрого доступа без чтения jsonl):
  firstMessage?: string;
  createdAt?: string;
  modifiedAt?: string;
  messageCount?: number;
  cwd?: string;
  fromIndex?: boolean; // true если данные получены из индекса, не из jsonl
};

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(min, Math.min(max, n));
}

function parseDateBound(input: unknown, field: string): number | undefined {
  if (input === undefined || input === null || input === "") return undefined;
  const s = String(input).trim();
  if (!s) return undefined;
  // accept "YYYY-MM-DD" (date only) or full ISO
  const isoLike = /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00` : s;
  const t = Date.parse(isoLike);
  if (Number.isNaN(t)) {
    throw new Error(`Invalid ${field}: ${input} (use YYYY-MM-DD or ISO datetime)`);
  }
  return t;
}

// YYYY-MM-DD "за этот день" (целиком, в локальной TZ пользователя).
// Возвращает {since, until} — until = конец дня (23:59:59.999 локально).
function parseDay(input: unknown, field: string): { since: number; until: number } | undefined {
  if (input === undefined || input === null || input === "") return undefined;
  const s = String(input).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    throw new Error(`Invalid ${field}: ${input} (use YYYY-MM-DD)`);
  }
  const since = Date.parse(s + "T00:00:00");
  const until = Date.parse(s + "T23:59:59.999");
  if (Number.isNaN(since) || Number.isNaN(until)) {
    throw new Error(`Invalid ${field}: ${input}`);
  }
  return { since, until };
}

// "последние N дней" — целое положительное число.
function parseDays(input: unknown, field: string): number | undefined {
  if (input === undefined || input === null || input === "") return undefined;
  const n = Number(input);
  if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
    throw new Error(`Invalid ${field}: ${input} (positive integer)`);
  }
  return n;
}

function getIndexCache(): Map<string, IndexEntry> | undefined {
  return cache.index;
}

function fingerprint(file: string): { size: number; mtimeMs: number } {
  try {
    const st = statSync(file);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return { size: 0, mtimeMs: 0 };
  }
}

// Основной путь: попробовать индекс, иначе прочитать jsonl.
async function buildRecord(file: string): Promise<SessionRecord> {
  const fp = fingerprint(file);
  const relPath = file.startsWith(SESSIONS_ROOT + "/") ? file.slice(SESSIONS_ROOT.length + 1) : file;
  const base: SessionRecord = {
    file,
    relPath,
    name: "",
    mtimeMs: fp.mtimeMs,
    sizeBytes: fp.size,
    lineCount: 0,
  };
  const idx = getIndexCache();
  const ix = idx?.get(file);
  if (ix?.info) {
    base.name = ix.info.name ?? "";
    base.firstMessage = ix.info.firstMessage;
    base.createdAt = ix.info.created;
    base.modifiedAt = ix.info.modified;
    base.messageCount = ix.info.messageCount;
    base.cwd = ix.info.cwd;
    base.fromIndex = true;
    return base;
  }
  // Сессии нет в индексе — это либо совсем свежая (только что созданная), либо
  // из другой cwd. Читаем jsonl — но закрываем стрим сразу после первого имени.
  try {
    const rl = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
    let firstTimestampSeen = false;
    for await (const line of rl) {
      base.lineCount += 1;
      if (!line.includes('"session_info"')) continue;
      try {
        const obj = JSON.parse(line);
        if (obj?.type === "session_info") {
          if (typeof obj.name === "string") base.name = obj.name;
          if (typeof obj.timestamp === "string" && !firstTimestampSeen) {
            base.firstTimestamp = obj.timestamp;
            firstTimestampSeen = true;
          }
        }
      } catch {}
      if (base.name && firstTimestampSeen) break; // уже знаем имя + первый ts — дальше можно не читать
    }
    rl.close();
  } catch {}
  return base;
}

// Собирает записи, используя кеш globalThis с TTL и инвалидацией по fingerprint файлов.
async function getRecords(): Promise<SessionRecord[]> {
  loadIndexFresh();
  let files: string[];
  try {
    files = walkJsonlSync(SESSIONS_ROOT);
  } catch (error: any) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  // Быстрый fingerprint всех файлов
  const filesFp = new Map<string, { size: number; mtimeMs: number }>();
  for (const f of files) filesFp.set(f, fingerprint(f));
  const cached = cache.records;
  const now = Date.now();
  if (cached && now - cached.builtAt < RECORDS_CACHE_TTL_MS && cached.filesFp.size === filesFp.size) {
    let allMatch = true;
    for (const [file, fp] of filesFp) {
      const old = cached.filesFp.get(file);
      if (!old || old.size !== fp.size || old.mtimeMs !== fp.mtimeMs) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) return cached.records;
  }
  // Строим заново. Параллельно (по 16) — быстрее на многоядерных, и не блокируем event loop.
  const records: SessionRecord[] = [];
  const queue = files.slice();
  const workers = Array.from({ length: 16 }, async () => {
    while (queue.length) {
      const f = queue.shift();
      if (!f) return;
      try {
        records.push(await buildRecord(f));
      } catch {}
    }
  });
  await Promise.all(workers);
  records.sort((a, b) => b.mtimeMs - a.mtimeMs);
  cache.records = { records, builtAt: now, filesFp };
  return records;
}

function walkJsonlSync(root: string): string[] {
  if (!lstatSync(root).isDirectory()) return [];
  const out: string[] = [];
  for (const e of readdirSync(root, { withFileTypes: true })) {
    const f = join(root, e.name);
    if (e.isDirectory()) out.push(...walkJsonlSync(f));
    else if (e.isFile() && f.endsWith(".jsonl") && lstatSync(f).nlink === 1) out.push(f);
  }
  return out;
}

// Accept only regular JSONL files below this worker's own session directory.
function sessionFile(path: string) {
  const rel = relative(SESSIONS_ROOT, resolve(SESSIONS_ROOT, path));
  if (!rel.endsWith(".jsonl") || rel.startsWith("../") || rel.includes("\0"))
    throw new Error("Укажи путь чата из action=list.");
  const parts = rel.split("/");
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY;
  let dir = openSync(SESSIONS_ROOT, flags);
  try {
    for (const part of parts.slice(0, -1)) {
      const next = openSync("/proc/self/fd/" + dir + "/" + part, flags);
      closeSync(dir);
      dir = next;
    }
    const fd = openSync(
      "/proc/self/fd/" + dir + "/" + parts.at(-1),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("Недопустимый файл истории.");
      return { fd, stat, abs: join(SESSIONS_ROOT, rel) };
    } catch (e) {
      closeSync(fd);
      throw e;
    }
  } finally {
    closeSync(dir);
  }
}

// ============================================================================
// Fuzzy matching: точное substring → нормализация → token-substring.
// Нечёткое совпадение помогает при опечатках и порядок слов не важен.
// ============================================================================
function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenize(s: string): string[] {
  return normalize(s).split(/\s+/).filter(Boolean);
}

// Левенштейн на одной строке O(N*M). Ранний выход при разнице длин > maxDist.
function levenshtein(a: string, b: string, maxDist: number): number {
  if (a === b) return 0;
  const la = a.length,
    lb = b.length;
  if (!la) return lb;
  if (!lb) return la;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  let prev = new Array<number>(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    const cur = new Array<number>(lb + 1);
    cur[0] = i;
    let rowMin = i;
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const v = Math.min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return maxDist + 1; // отсекаем плохие ветки
    prev = cur;
  }
  return prev[lb];
}

function nameMatchesQuery(name: string, query: string): boolean {
  if (!query) return true;
  const q = normalize(query);
  if (!q) return true;
  const n = normalize(name);
  // 1. Substring match (быстрый путь, в т.ч. с нормализацией ё→е).
  if (n.includes(q)) return true;
  // 2. Для очень коротких запросов (< 2) только substring — иначе шум.
  if (q.length < 2) return false;
  // 3. Token match: каждый токен запроса должен найтись в токенах имени.
  const qTokens = tokenize(query);
  if (qTokens.length === 0) return false;
  const nTokens = tokenize(name);
  if (nTokens.length === 0) return false;
  return qTokens.every((qt) => {
    // короткие токены (<= 3) — строго substring (Левенштейн слишком шумный)
    if (qt.length <= 3) return nTokens.some((nt) => nt.includes(qt));
    // длинные — substring или префикс токена имени
    if (nTokens.some((nt) => nt.includes(qt) || nt.startsWith(qt))) return true;
    // 4. Fuzzy (Левенштейн): допускаем max(1, floor(len/4)) правок.
    //    Это покрывает опечатки вида "доработак" → "доработка" (dist=1).
    const maxDist = Math.max(1, Math.floor(qt.length / 4));
    return nTokens.some((nt) => {
      if (Math.abs(nt.length - qt.length) > maxDist) return false;
      return levenshtein(qt, nt, maxDist) <= maxDist;
    });
  });
}

function formatRecord(rec: SessionRecord, index: number): string {
  const mtime = new Date(rec.mtimeMs).toISOString().replace("T", " ").slice(0, 19) + "Z";
  const sizeKb = (rec.sizeBytes / 1024).toFixed(1);
  const label = rec.name || "(unnamed)";
  return [
    `${index + 1}. ${label}`,
    `   mtime=${mtime}  size=${sizeKb}KB  lines=${rec.lineCount}`,
    `   ${rec.relPath}`,
  ].join("\n");
}

// Компактный формат: только порядковый номер + короткий mtime + имя.
function formatRecordCompact(rec: SessionRecord, index: number): string {
  const mtime = new Date(rec.mtimeMs).toISOString().slice(0, 16).replace("T", " ");
  const label = rec.name || "(unnamed)";
  return `${String(index + 1).padStart(3, " ")}. ${mtime}  ${label}`;
}

function formatMessage(msg: unknown, idx: number): string {
  if (!msg || typeof msg !== "object") return `[${idx + 1}] (non-message entry)`;
  const m = msg as { role?: string; content?: unknown; toolName?: string };
  const role = m.role || "unknown";
  if (m.toolName) {
    return `[${idx + 1}] tool:${m.toolName} role:${role}`;
  }
  if (!["user", "assistant"].includes(role)) return `[${idx + 1}] role:${role}`;
  const text = extractText(m.content);
  if (!text) return `[${idx + 1}] role:${role} (no text)`;
  const trimmed = text.length > 800 ? text.slice(0, 800) + "…[truncated]" : text;
  return `[${idx + 1}] ${role}:\n${trimmed}`;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => p?.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

type ReadArgs = { path: string; startLine?: number; limit?: number };

async function readSession(args: ReadArgs): Promise<ReturnType<typeof textResult>> {
  if (!args.path || typeof args.path !== "string") {
    throw new Error("path is required for read");
  }
  const { fd, stat: st, abs } = sessionFile(args.path);
  const startLine = clampInt(args.startLine, 0, 0, 1_000_000);
  const limit = clampInt(args.limit, DEFAULT_READ_LINES, 1, MAX_READ_LINES);
  const entries: { idx: number; parsed: unknown }[] = [];
  let scanned = 0;
  let stoppedBecauseLimit = false;
  const input = createReadStream(abs, { fd, encoding: "utf8", autoClose: true });
  const rl = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const raw of rl) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = undefined;
      }
      const obj = parsed as { type?: string } | undefined;
      const isInteresting = obj && (obj.type === "message" || obj.type === "session_info");
      if (scanned < startLine) {
        scanned += 1;
        continue;
      }
      if (isInteresting) {
        if (entries.length >= limit) {
          stoppedBecauseLimit = true;
          break;
        }
        entries.push({ idx: scanned, parsed });
      }
      scanned += 1;
    }
  } finally {
    rl.close();
    input.destroy();
  }
  const blocks: string[] = [
    `Session: ${abs}`,
    `Size: ${(st.size / 1024).toFixed(1)}KB  mtime: ${new Date(st.mtimeMs).toISOString()}`,
  ];
  let printed = 0;
  for (const e of entries) {
    const obj = e.parsed as { type?: string; message?: unknown } | undefined;
    if (!obj) continue;
    if (obj.type === "session_info") {
      const info = obj as { name?: string; timestamp?: string };
      blocks.push(`-- session_info --`);
      blocks.push(`name: ${info.name ?? "(unnamed)"}`);
      blocks.push(`timestamp: ${info.timestamp ?? "?"}`);
      printed += 1;
      continue;
    }
    if (obj.type === "message" && obj.message) {
      blocks.push(formatMessage(obj.message, e.idx));
      printed += 1;
      continue;
    }
  }
  if (printed === 0) {
    blocks.push(
      stoppedBecauseLimit
        ? "(no session_info/message entries in the requested window)"
        : "(no session_info/message entries found in this file)",
    );
  }

  return textResult(blocks.join("\n\n"), {
    path: abs,
    startLine,
    limit,
    linesScanned: scanned,
    entriesPrinted: printed,
    reachedLimit: stoppedBecauseLimit,
    sizeBytes: st.size,
  });
}

function textResult(text: string, details: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text }], details };
}

export default function sessionSearchExtension(pi: any) {
  pi.registerTool({
    name: "session_search",
    label: "Session Search",
    description:
      "Search and read this employee’s previous chat sessions stored in ~/.pi/agent/sessions/. Use action=list to find chats by name and time; action=read to open one.",
    promptSnippet: "Search past chat sessions by name and time, and read their contents.",
    promptGuidelines: [
      "Use session_search when the user refers to an earlier chat ('в каком чате мы это обсуждали', 'найди прошлый разговор про X').",
      "Filter with action=list (query + since/until/day/days, compact=true for a short list), then action=read on the chosen session.",
    ],
    parameters: Type.Object({
      action: Type.Union([Type.Literal("list"), Type.Literal("read")], {
        description: "list = find sessions, read = open a session transcript",
      }),
      query: Type.Optional(
        Type.String({
          description:
            "Case-insensitive substring filter for session name. Empty = match all (including unnamed).",
        }),
      ),
      since: Type.Optional(
        Type.String({
          description: "Only sessions with mtime >= this. Accepts YYYY-MM-DD or ISO datetime.",
        }),
      ),
      until: Type.Optional(
        Type.String({
          description: "Only sessions with mtime <= this. Accepts YYYY-MM-DD or ISO datetime.",
        }),
      ),
      day: Type.Optional(
        Type.String({
          description: "Shorthand for an exact local day: YYYY-MM-DD. Overrides since/until if set.",
        }),
      ),
      days: Type.Optional(
        Type.Number({
          description:
            "Shorthand for the last N days: now - N*24h as since, until=now (unless since/until/day set).",
        }),
      ),
      limit: Type.Optional(
        Type.Number({
          description: `Max results to return for action=list (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`,
        }),
      ),
      compact: Type.Optional(
        Type.Boolean({
          description: "If true, output is a short list of names + mtime only (no path/size/lines).",
        }),
      ),
      path: Type.Optional(
        Type.String({
          description: "For action=read: session file path. Absolute, or relative to ~/.pi/agent/sessions/.",
        }),
      ),
      startLine: Type.Optional(
        Type.Number({
          description: "For action=read: line offset to start from (default 0).",
        }),
      ),
    }),

    async execute(_toolCallId: string, params: any) {
      const action = String(params.action || "").trim();

      if (action === "list") {
        const query = (params.query ? String(params.query) : "").trim();
        // day перекрывает since/until (точные рамки дня)
        const dayRange = parseDay(params.day, "day");
        const days = parseDays(params.days, "days");
        let sinceMs: number | undefined = dayRange?.since ?? parseDateBound(params.since, "since");
        let untilMs: number | undefined = dayRange?.until ?? parseDateBound(params.until, "until");
        if (days !== undefined) {
          const now = Date.now();
          sinceMs = now - days * 24 * 60 * 60 * 1000;
          if (untilMs === undefined) untilMs = now;
        }
        const limit = clampInt(params.limit, DEFAULT_LIMIT, 1, MAX_LIMIT);
        const compact = params.compact === true;

        const t0 = Date.now();
        const records = await getRecords();
        const tIndexed = Date.now() - t0;

        const filtered = records.filter((rec) => {
          if (query && !nameMatchesQuery(rec.name, query)) return false;
          if (sinceMs !== undefined && rec.mtimeMs < sinceMs) return false;
          if (untilMs !== undefined && rec.mtimeMs > untilMs) return false;
          return true;
        });

        const sliced = filtered.slice(0, limit);
        const totalScanned = records.length;
        const totalMatched = filtered.length;

        if (sliced.length === 0) {
          const hint = query
            ? `No sessions matching "${query}"${sinceMs || untilMs ? " in the given time range" : ""}.`
            : "No sessions found.";
          return textResult(hint, {
            scanned: totalScanned,
            matched: 0,
            shown: 0,
            query,
            since: sinceMs ? new Date(sinceMs).toISOString() : null,
            until: untilMs ? new Date(untilMs).toISOString() : null,
            indexMs: tIndexed,
          });
        }

        const rangeNote = sinceMs || untilMs ? " in time range" : "";
        const header = `Found ${totalMatched} session(s)${query ? ` matching "${query}"` : ""}${rangeNote} (showing ${sliced.length}, indexed ${totalScanned} in ${tIndexed}ms):\n`;
        const body = sliced.map((r, i) => (compact ? formatRecordCompact(r, i) : formatRecord(r, i))).join("\n");
        return textResult(header + body, {
          scanned: totalScanned,
          matched: totalMatched,
          shown: sliced.length,
          query: query || null,
          since: sinceMs ? new Date(sinceMs).toISOString() : null,
          until: untilMs ? new Date(untilMs).toISOString() : null,
          compact,
          indexMs: tIndexed,
          sessions: sliced.map((r) => ({
            name: r.name || null,
            mtime: new Date(r.mtimeMs).toISOString(),
            sizeBytes: r.sizeBytes,
            lineCount: r.lineCount,
            path: r.relPath,
          })),
        });
      }

      if (action === "read") {
        return readSession({
          path: String(params.path || ""),
          startLine: params.startLine,
          limit: params.limit,
        });
      }

      throw new Error(`Unknown action: ${action}. Use "list" or "read".`);
    },
  });

  pi.registerCommand("sessions", {
    description:
      "List recent chat sessions: /sessions [query] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--day YYYY-MM-DD] [--days N] [--limit N] [--names]",
    handler: async (args: string, ctx: any) => {
      // tiny CLI parser: positional = query, flags = --since/--until/--day/--days/--limit/--names
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const queryParts: string[] = [];
      let since: string | undefined;
      let until: string | undefined;
      let day: string | undefined;
      let days: number | undefined;
      let limit: number | undefined;
      let compact = false;
      for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t === "--since") {
          since = tokens[++i];
          continue;
        }
        if (t === "--until") {
          until = tokens[++i];
          continue;
        }
        if (t === "--day") {
          day = tokens[++i];
          continue;
        }
        if (t === "--days") {
          days = Number(tokens[++i]);
          continue;
        }
        if (t === "--limit") {
          limit = Number(tokens[++i]);
          continue;
        }
        if (t === "--names") {
          compact = true;
          continue;
        }
        queryParts.push(t);
      }
      const query = queryParts.join(" ").trim();

      try {
        const records = await getRecords();

        const dayRange = parseDay(day, "day");
        let sinceMs: number | undefined = dayRange?.since ?? parseDateBound(since, "since");
        let untilMs: number | undefined = dayRange?.until ?? parseDateBound(until, "until");
        if (days !== undefined) {
          const now = Date.now();
          sinceMs = now - days * 24 * 60 * 60 * 1000;
          if (untilMs === undefined) untilMs = now;
        }
        const effLimit = clampInt(limit, compact ? 30 : 10, 1, MAX_LIMIT);

        const filtered = records.filter((rec) => {
          if (query && !nameMatchesQuery(rec.name, query)) return false;
          if (sinceMs !== undefined && rec.mtimeMs < sinceMs) return false;
          if (untilMs !== undefined && rec.mtimeMs > untilMs) return false;
          return true;
        });

        if (filtered.length === 0) {
          ctx.ui.notify(
            `No sessions${query ? ` matching "${query}"` : ""}${sinceMs || untilMs ? " in the given time range" : ""}.`,
            "info",
          );
          return;
        }
        const shown = filtered.slice(0, effLimit);
        const header = `Found ${filtered.length} (showing ${shown.length}):`;
        const lines = shown.map((r, i) => {
          if (compact) {
            const mtime = new Date(r.mtimeMs).toISOString().slice(0, 16).replace("T", " ");
            const label = r.name || "(unnamed)";
            return `${String(i + 1).padStart(3, " ")}. ${mtime}  ${label}`;
          }
          const mtime = new Date(r.mtimeMs).toISOString().replace("T", " ").slice(0, 19) + "Z";
          const label = r.name || "(unnamed)";
          return `${i + 1}. ${label}  [${mtime}]  ${r.relPath}`;
        });
        ctx.ui.notify(`${header}\n${lines.join("\n")}`, "info");
      } catch (error) {
        ctx.ui.notify(
          error instanceof Error ? `Sessions failed: ${error.message}` : `Sessions failed: ${String(error)}`,
          "error",
        );
      }
    },
  });
}
