import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { makeSessionKey } from "../state.mjs";

export const EXTRA_PROVIDER_IDS = [
    "cursor",
    "gemini",
    "antigravity",
    "kiro",
    "codebuddy",
    "opencode",
    "cline",
    "roo-code",
];

const SQLITE_BUSY_TIMEOUT_MS = 2000;

let sqlitePromise = null;
async function getDatabaseSync() {
    if (!sqlitePromise) {
        sqlitePromise = import("node:sqlite").then((m) => m.DatabaseSync).catch(() => null);
    }
    return sqlitePromise;
}

async function openReadOnlySqlite(dbPath, timeout = SQLITE_BUSY_TIMEOUT_MS) {
    const DatabaseSync = await getDatabaseSync();
    if (!DatabaseSync) return null;
    return new DatabaseSync(dbPath, { open: true, readOnly: true, timeout });
}

export function uriToLocalPath(raw) {
    if (typeof raw !== "string" || !raw.trim()) return "";
    const trimmed = raw.trim();
    if (!trimmed.startsWith("file:")) return trimmed;
    try {
        return fileURLToPath(trimmed);
    } catch {
        return "";
    }
}

function cleanText(raw, fallback = "Untitled session") {
    if (typeof raw !== "string") return fallback;
    const cleaned = raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (!cleaned) return fallback;
    return cleaned.length > 140 ? `${cleaned.slice(0, 137)}...` : cleaned;
}

function stringifyOutput(output) {
    if (typeof output === "string") return output;
    if (Array.isArray(output)) {
        return output
            .map((x) => (typeof x === "string" ? x : (typeof x?.text === "string" ? x.text : JSON.stringify(x))))
            .join("\n");
    }
    if (output && typeof output === "object") {
        if (typeof output.content === "string") return output.content;
        if (typeof output.output === "string") return output.output;
        return JSON.stringify(output);
    }
    return "";
}

function safeJsonParse(raw) {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== "string") return raw;
    try {
        return JSON.parse(raw);
    } catch {
        return { raw };
    }
}

function getAppConfigBase(appName) {
    if (process.platform === "win32") {
        return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), appName, "User");
    }
    if (process.platform === "darwin") {
        return join(homedir(), "Library", "Application Support", appName, "User");
    }
    return join(homedir(), ".config", appName, "User");
}

async function streamJsonl(filePath, onRecord, signal) {
    const stream = createReadStream(filePath, { encoding: "utf8" });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    let skippedLines = 0;
    try {
        for await (const line of rl) {
            if (signal?.aborted) break;
            const trimmed = line.trim();
            if (!trimmed || !trimmed.startsWith("{")) continue;
            try {
                onRecord(JSON.parse(trimmed));
            } catch {
                skippedLines += 1;
            }
        }
    } finally {
        rl.close();
        stream.destroy();
    }
    return { skippedLines };
}

// ---------------------------------------------------------------------------
// 1. Gemini CLI (~/.gemini/tmp/<project_hash>/chats/session-*.json)
// ---------------------------------------------------------------------------
async function indexGemini(root = join(homedir(), ".gemini", "tmp")) {
    const out = [];
    if (!existsSync(root)) return out;
    let projectDirs;
    try {
        projectDirs = await readdir(root, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const dir of projectDirs) {
        if (!dir.isDirectory()) continue;
        const chatsDir = join(root, dir.name, "chats");
        if (!existsSync(chatsDir)) continue;
        let files;
        try {
            files = await readdir(chatsDir, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const f of files) {
            if (!f.isFile() || !f.name.endsWith(".json")) continue;
            const filePath = join(chatsDir, f.name);
            try {
                const st = await stat(filePath);
                if (st.size > 0) out.push({ kind: "gemini", filePath, size: st.size, mtimeMs: st.mtimeMs });
            } catch {
                // skip
            }
        }
    }
    return out;
}

async function hydrateGemini(item) {
    const raw = JSON.parse(await readFile(item.filePath, "utf8"));
    const sessionId = raw.sessionId || basename(item.filePath, ".json");
    const messages = Array.isArray(raw.messages) ? raw.messages : [];
    let title = raw.title || raw.summary || "";
    let model = "";
    for (const m of messages) {
        if (!title && m?.type === "user" && typeof m.content === "string") title = cleanText(m.content, "");
        if (!model && m?.type === "gemini" && typeof m.model === "string") model = m.model;
        if (title && model) break;
    }
    const updatedAtMs = raw.lastUpdated ? (Date.parse(raw.lastUpdated) || item.mtimeMs) : item.mtimeMs;
    return {
        key: makeSessionKey("gemini", sessionId),
        source: "gemini",
        sourceLabel: "Gemini CLI",
        clientName: "gemini-cli",
        sessionId,
        title: cleanText(title, sessionId),
        cwd: raw.cwd || raw.projectRoot || "",
        repository: "",
        branch: "",
        model,
        filePath: item.filePath,
        fileSize: item.size,
        createdAt: raw.startTime || new Date(updatedAtMs).toISOString(),
        updatedAt: new Date(updatedAtMs).toISOString(),
        updatedAtMs,
    };
}

async function convertGemini(session) {
    const raw = JSON.parse(await readFile(session.filePath, "utf8"));
    const rawEvents = [];
    const messages = Array.isArray(raw.messages) ? raw.messages : [];
    for (const m of messages) {
        if (!m || typeof m !== "object") continue;
        if (m.type === "user") {
            const text = stringifyOutput(m.content);
            if (text.trim()) rawEvents.push({ type: "user.message", data: { content: text } });
        } else if (m.type === "gemini" || m.type === "assistant") {
            const text = stringifyOutput(m.content);
            const toolCalls = Array.isArray(m.toolCalls) ? m.toolCalls : [];
            const toolRequests = toolCalls.map((tc) => ({
                toolCallId: tc.id || randomUUID(),
                name: tc.name || "gemini_tool",
                ...(tc.args !== undefined ? { arguments: tc.args } : {}),
            }));
            if (text.trim() || toolRequests.length) {
                rawEvents.push({
                    type: "assistant.message",
                    data: {
                        messageId: m.id || randomUUID(),
                        content: text,
                        ...(m.model ? { model: m.model } : {}),
                        ...(toolRequests.length ? { toolRequests } : {}),
                    },
                });
            }
            for (let i = 0; i < toolCalls.length; i += 1) {
                const tc = toolCalls[i];
                const tr = toolRequests[i];
                rawEvents.push({
                    type: "tool.execution_start",
                    data: { toolCallId: tr.toolCallId, toolName: tr.name, ...(tr.arguments !== undefined ? { arguments: tr.arguments } : {}) },
                });
                const ok = tc.status !== "error" && !tc.error;
                rawEvents.push({
                    type: "tool.execution_complete",
                    data: ok
                        ? { toolCallId: tr.toolCallId, success: true, result: { content: stringifyOutput(tc.result ?? tc.output ?? "") } }
                        : { toolCallId: tr.toolCallId, success: false, error: { message: stringifyOutput(tc.error || "Tool failed") } },
                });
            }
        }
    }
    return { rawEvents, skippedLines: 0 };
}

// ---------------------------------------------------------------------------
// 2. Google Antigravity (~/.gemini/antigravity/brain/<uuid>/transcript*.jsonl)
// ---------------------------------------------------------------------------
async function indexAntigravity(root = join(homedir(), ".gemini", "antigravity", "brain")) {
    const out = [];
    if (!existsSync(root)) return out;
    let dirs;
    try {
        dirs = await readdir(root, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const d of dirs) {
        if (!d.isDirectory() || d.name.startsWith(".")) continue;
        const dirPath = join(root, d.name);
        const fullPath = join(dirPath, "transcript_full.jsonl");
        const compactPath = join(dirPath, "transcript.jsonl");
        const filePath = existsSync(fullPath) ? fullPath : (existsSync(compactPath) ? compactPath : null);
        if (!filePath) continue;
        try {
            const st = await stat(filePath);
            if (st.size > 0) out.push({ kind: "antigravity", id: d.name, dirPath, filePath, size: st.size, mtimeMs: st.mtimeMs });
        } catch {
            // skip
        }
    }
    return out;
}

async function hydrateAntigravity(item) {
    let title = "";
    let cwd = "";
    let model = "";
    let createdAt = "";
    await streamJsonl(item.filePath, (rec) => {
        if (!createdAt && typeof rec.timestamp === "string") createdAt = rec.timestamp;
        if (!cwd && typeof rec.cwd === "string") cwd = rec.cwd;
        if (!cwd && typeof rec.workspace === "string") cwd = rec.workspace;
        if (!model && typeof rec.model === "string") model = rec.model;
        if (!title && (rec.role === "user" || rec.type === "user" || rec.type === "user_input")) {
            const text = stringifyOutput(rec.content ?? rec.text ?? rec.message?.content ?? "");
            const c = cleanText(text, "");
            if (c) title = c;
        }
    });
    return {
        key: makeSessionKey("antigravity", item.id),
        source: "antigravity",
        sourceLabel: "Antigravity",
        clientName: "antigravity",
        sessionId: item.id,
        title: title || item.id,
        cwd,
        repository: "",
        branch: "",
        model,
        filePath: item.filePath,
        fileSize: item.size,
        createdAt: createdAt || new Date(item.mtimeMs).toISOString(),
        updatedAt: new Date(item.mtimeMs).toISOString(),
        updatedAtMs: item.mtimeMs,
    };
}

async function convertAntigravity(session, { signal } = {}) {
    const rawEvents = [];
    const { skippedLines } = await streamJsonl(session.filePath, (rec) => {
        const role = rec.role || rec.message?.role || rec.type;
        if (role === "user" || role === "user_input") {
            const text = stringifyOutput(rec.content ?? rec.text ?? rec.message?.content ?? "");
            if (text.trim()) rawEvents.push({ type: "user.message", data: { content: text } });
        } else if (role === "assistant" || role === "model" || role === "agent") {
            const text = stringifyOutput(rec.content ?? rec.text ?? rec.message?.content ?? "");
            if (text.trim()) {
                rawEvents.push({
                    type: "assistant.message",
                    data: { messageId: rec.id || randomUUID(), content: text, ...(rec.model ? { model: rec.model } : {}) },
                });
            }
        } else if (rec.type === "tool_call" || rec.type === "tool_use") {
            const toolCallId = rec.toolCallId || rec.call_id || rec.id || randomUUID();
            const toolName = rec.toolName || rec.name || "tool";
            const args = safeJsonParse(rec.arguments ?? rec.input);
            rawEvents.push({
                type: "assistant.message",
                data: { messageId: randomUUID(), content: "", toolRequests: [{ toolCallId, name: toolName, ...(args !== undefined ? { arguments: args } : {}) }] },
            });
            rawEvents.push({ type: "tool.execution_start", data: { toolCallId, toolName, ...(args !== undefined ? { arguments: args } : {}) } });
        } else if (rec.type === "tool_result" || rec.type === "tool_output") {
            const toolCallId = rec.toolCallId || rec.call_id || rec.tool_use_id;
            if (!toolCallId) return;
            const ok = !rec.is_error && !rec.error;
            rawEvents.push({
                type: "tool.execution_complete",
                data: ok
                    ? { toolCallId, success: true, result: { content: stringifyOutput(rec.output ?? rec.content ?? rec.result ?? "") } }
                    : { toolCallId, success: false, error: { message: stringifyOutput(rec.error ?? rec.content ?? "Tool failed") } },
            });
        }
    }, signal);
    return { rawEvents, skippedLines };
}

// ---------------------------------------------------------------------------
// 3. CodeBuddy / WorkBuddy (~/.codebuddy/projects/<mangled-cwd>/<id>.jsonl)
// ---------------------------------------------------------------------------
async function indexCodeBuddy(root = join(process.env.CODEBUDDY_CONFIG_DIR || join(homedir(), ".codebuddy"), "projects")) {
    const out = [];
    if (!existsSync(root)) return out;
    let projectDirs;
    try {
        projectDirs = await readdir(root, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const dir of projectDirs) {
        if (!dir.isDirectory()) continue;
        const projPath = join(root, dir.name);
        let files;
        try {
            files = await readdir(projPath, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const f of files) {
            if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
            const filePath = join(projPath, f.name);
            try {
                const st = await stat(filePath);
                if (st.size > 0) out.push({ kind: "codebuddy", filePath, size: st.size, mtimeMs: st.mtimeMs });
            } catch {
                // skip
            }
        }
    }
    return out;
}

async function hydrateCodeBuddy(item) {
    let sessionId = basename(item.filePath, ".jsonl");
    let cwd = "";
    let model = "";
    let title = "";
    let createdAt = "";
    await streamJsonl(item.filePath, (rec) => {
        if (rec.sessionId && typeof rec.sessionId === "string") sessionId = rec.sessionId;
        if (!cwd && typeof rec.cwd === "string") cwd = rec.cwd;
        if (!model && typeof rec.model === "string") model = rec.model;
        if (!model && typeof rec.message?.model === "string") model = rec.message.model;
        if (!createdAt && rec.timestamp) {
            createdAt = typeof rec.timestamp === "number" ? new Date(rec.timestamp).toISOString() : String(rec.timestamp);
        }
        if (!title && (rec.type === "user" || rec.role === "user" || rec.message?.role === "user")) {
            const text = stringifyOutput(rec.content ?? rec.message?.content ?? "");
            const c = cleanText(text, "");
            if (c) title = c;
        }
    });
    return {
        key: makeSessionKey("codebuddy", sessionId),
        source: "codebuddy",
        sourceLabel: "CodeBuddy",
        clientName: "codebuddy",
        sessionId,
        title: title || sessionId,
        cwd,
        repository: "",
        branch: "",
        model,
        filePath: item.filePath,
        fileSize: item.size,
        createdAt: createdAt || new Date(item.mtimeMs).toISOString(),
        updatedAt: new Date(item.mtimeMs).toISOString(),
        updatedAtMs: item.mtimeMs,
    };
}

async function convertCodeBuddy(session, { signal } = {}) {
    const rawEvents = [];
    const { skippedLines } = await streamJsonl(session.filePath, (rec) => {
        const msg = rec.message && typeof rec.message === "object" ? rec.message : rec;
        const role = msg.role || rec.type;
        if (role === "user") {
            const content = msg.content;
            if (Array.isArray(content)) {
                const texts = [];
                for (const b of content) {
                    if (b?.type === "tool_result" && b.tool_use_id) {
                        rawEvents.push({
                            type: "tool.execution_complete",
                            data: b.is_error
                                ? { toolCallId: b.tool_use_id, success: false, error: { message: stringifyOutput(b.content) || "Tool error" } }
                                : { toolCallId: b.tool_use_id, success: true, result: { content: stringifyOutput(b.content) } },
                        });
                    } else if (b?.type === "text" && typeof b.text === "string") {
                        texts.push(b.text);
                    }
                }
                const joined = texts.join("\n").trim();
                if (joined) rawEvents.push({ type: "user.message", data: { content: joined } });
            } else {
                const text = stringifyOutput(content);
                if (text.trim()) rawEvents.push({ type: "user.message", data: { content: text } });
            }
        } else if (role === "assistant") {
            const content = msg.content;
            const texts = [];
            const toolReqs = [];
            if (Array.isArray(content)) {
                for (const b of content) {
                    if (b?.type === "text" && typeof b.text === "string") texts.push(b.text);
                    else if ((b?.type === "tool_use" || b?.type === "function_call") && (b.id || b.call_id) && b.name) {
                        toolReqs.push({ toolCallId: b.id || b.call_id, name: b.name, ...(b.input !== undefined || b.arguments !== undefined ? { arguments: safeJsonParse(b.input ?? b.arguments) } : {}) });
                    }
                }
            } else {
                texts.push(stringifyOutput(content));
            }
            const joined = texts.join("\n").trim();
            if (joined || toolReqs.length) {
                rawEvents.push({
                    type: "assistant.message",
                    data: { messageId: msg.id || rec.id || randomUUID(), content: joined, ...(msg.model ? { model: msg.model } : {}), ...(toolReqs.length ? { toolRequests: toolReqs } : {}) },
                });
                for (const tr of toolReqs) {
                    rawEvents.push({ type: "tool.execution_start", data: { toolCallId: tr.toolCallId, toolName: tr.name, ...(tr.arguments !== undefined ? { arguments: tr.arguments } : {}) } });
                }
            }
        } else if (rec.type === "function_call" && rec.name) {
            const toolCallId = rec.call_id || rec.id || randomUUID();
            const args = safeJsonParse(rec.arguments ?? rec.input);
            rawEvents.push({ type: "assistant.message", data: { messageId: randomUUID(), content: "", toolRequests: [{ toolCallId, name: rec.name, ...(args !== undefined ? { arguments: args } : {}) }] } });
            rawEvents.push({ type: "tool.execution_start", data: { toolCallId, toolName: rec.name, ...(args !== undefined ? { arguments: args } : {}) } });
        } else if (rec.type === "function_call_result" && (rec.call_id || rec.tool_use_id)) {
            const toolCallId = rec.call_id || rec.tool_use_id;
            const ok = !rec.is_error && !rec.error;
            rawEvents.push({
                type: "tool.execution_complete",
                data: ok
                    ? { toolCallId, success: true, result: { content: stringifyOutput(rec.output ?? rec.result ?? rec.content ?? "") } }
                    : { toolCallId, success: false, error: { message: stringifyOutput(rec.error ?? rec.output ?? "Tool error") } },
            });
        }
    }, signal);
    return { rawEvents, skippedLines };
}

// ---------------------------------------------------------------------------
// 4. OpenCode (both newer SQLite opencode.db and legacy storage/ JSON tree)
// ---------------------------------------------------------------------------
function getOpenCodeDataDirs() {
    return [
        join(homedir(), ".local", "share", "opencode"),
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "opencode") : "",
    ].filter(Boolean);
}

function getOpenCodeStorageRoot() {
    const dirs = getOpenCodeDataDirs();
    for (const d of dirs) {
        const s = join(d, "storage");
        if (existsSync(s)) return s;
    }
    return join(dirs[0], "storage");
}

function getOpenCodeDbPath() {
    for (const d of getOpenCodeDataDirs()) {
        const p = join(d, "opencode.db");
        if (existsSync(p)) return p;
    }
    return join(getOpenCodeDataDirs()[0], "opencode.db");
}

async function indexOpenCodeSqlite(dbPath = getOpenCodeDbPath()) {
    if (!dbPath || !existsSync(dbPath)) return [];

    const out = [];
    let db;
    try {
        db = await openReadOnlySqlite(dbPath);
        if (!db) return [];
        const rows = db.prepare("SELECT id, directory, title, time_created, time_updated, time_archived FROM session WHERE time_archived IS NULL").all();
        for (const row of rows) {
            const mtimeMs = Number(row.time_updated) || Number(row.time_created) || Date.now();
            out.push({
                kind: "opencode",
                isSqlite: true,
                id: row.id,
                dbPath,
                filePath: dbPath,
                title: cleanText(row.title || row.id, row.id),
                cwd: row.directory || "",
                size: 0,
                createdAt: row.time_created ? new Date(Number(row.time_created)).toISOString() : new Date(mtimeMs).toISOString(),
                mtimeMs,
            });
        }
    } catch {
        return [];
    } finally {
        try { db?.close(); } catch {}
    }
    return out;
}

async function indexOpenCode(storageRoot = getOpenCodeStorageRoot(), dbPath = getOpenCodeDbPath()) {
    const out = [];
    const sqliteItems = await indexOpenCodeSqlite(dbPath);
    const sqliteIds = new Set(sqliteItems.map((i) => i.id));
    out.push(...sqliteItems);

    const sessRoot = join(storageRoot, "session");
    if (!existsSync(sessRoot)) return out;
    let projectDirs;
    try {
        projectDirs = await readdir(sessRoot, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const dir of projectDirs) {
        if (!dir.isDirectory()) continue;
        const projPath = join(sessRoot, dir.name);
        let files;
        try {
            files = await readdir(projPath, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const f of files) {
            if (!f.isFile() || !f.name.endsWith(".json")) continue;
            const sessionId = basename(f.name, ".json");
            if (sqliteIds.has(sessionId)) continue;
            const filePath = join(projPath, f.name);
            try {
                const st = await stat(filePath);
                if (st.size > 0) out.push({ kind: "opencode", isSqlite: false, id: sessionId, storageRoot, filePath, size: st.size, mtimeMs: st.mtimeMs });
            } catch {
                // skip
            }
        }
    }
    return out;
}

async function hydrateOpenCode(item) {
    if (item.isSqlite) {
        return {
            key: makeSessionKey("opencode", item.id),
            source: "opencode",
            sourceLabel: "OpenCode",
            clientName: "opencode",
            sessionId: item.id,
            title: item.title,
            cwd: item.cwd,
            repository: "",
            branch: "",
            model: "",
            filePath: item.dbPath,
            dbPath: item.dbPath,
            isSqlite: true,
            deletable: false,
            fileSize: item.size,
            createdAt: item.createdAt,
            updatedAt: new Date(item.mtimeMs).toISOString(),
            updatedAtMs: item.mtimeMs,
        };
    }
    const raw = JSON.parse(await readFile(item.filePath, "utf8"));
    const sessionId = raw.id || basename(item.filePath, ".json");
    const updatedAtMs = raw.time?.updated || item.mtimeMs;
    const createdAt = raw.time?.created ? new Date(raw.time.created).toISOString() : new Date(updatedAtMs).toISOString();
    return {
        key: makeSessionKey("opencode", sessionId),
        source: "opencode",
        sourceLabel: "OpenCode",
        clientName: "opencode",
        sessionId,
        title: cleanText(raw.title || sessionId, sessionId),
        cwd: raw.directory || "",
        repository: "",
        branch: "",
        model: "",
        filePath: item.filePath,
        storageRoot: item.storageRoot,
        isSqlite: false,
        fileSize: item.size,
        createdAt,
        updatedAt: new Date(updatedAtMs).toISOString(),
        updatedAtMs,
    };
}

function emitOpenCodeMessage(msgId, msg, parts, rawEvents) {
    if (msg.role === "user") {
        const texts = parts.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text);
        const joined = texts.join("\n").trim();
        if (joined) rawEvents.push({ type: "user.message", data: { content: joined } });
    } else if (msg.role === "assistant") {
        const texts = [];
        const toolParts = [];
        for (const p of parts) {
            if (p?.type === "text" && typeof p.text === "string") texts.push(p.text);
            else if (p?.type === "tool") toolParts.push(p);
        }
        const toolRequests = toolParts.map((tp) => ({
            toolCallId: tp.callID || tp.id || randomUUID(),
            name: tp.tool || "opencode_tool",
            ...(tp.state?.input !== undefined ? { arguments: tp.state.input } : {}),
        }));
        const joined = texts.join("\n").trim();
        if (joined || toolRequests.length) {
            rawEvents.push({
                type: "assistant.message",
                data: {
                    messageId: msgId,
                    content: joined,
                    ...(msg.modelID ? { model: msg.modelID } : {}),
                    ...(toolRequests.length ? { toolRequests } : {}),
                },
            });
        }
        for (let i = 0; i < toolParts.length; i += 1) {
            const tp = toolParts[i];
            const tr = toolRequests[i];
            rawEvents.push({
                type: "tool.execution_start",
                data: { toolCallId: tr.toolCallId, toolName: tr.name, ...(tr.arguments !== undefined ? { arguments: tr.arguments } : {}) },
            });
            const ok = tp.state?.status !== "error" && !tp.state?.error;
            rawEvents.push({
                type: "tool.execution_complete",
                data: ok
                    ? { toolCallId: tr.toolCallId, success: true, result: { content: stringifyOutput(tp.state?.output ?? "") } }
                    : { toolCallId: tr.toolCallId, success: false, error: { message: stringifyOutput(tp.state?.error || "Tool failed") } },
            });
        }
    }
}

async function convertOpenCode(session) {
    const rawEvents = [];
    if (session.isSqlite || (session.dbPath && session.dbPath.endsWith(".db"))) {
        const db = await openReadOnlySqlite(session.dbPath || session.filePath);
        if (!db) throw new Error("node:sqlite is unavailable in this Node.js runtime.");
        try {
            const msgRows = db.prepare("SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC").all(session.sessionId);
            const partStmt = db.prepare("SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC, id ASC");
            for (const mr of msgRows) {
                let msg;
                try { msg = JSON.parse(mr.data); } catch { continue; }
                const parts = partStmt.all(mr.id).map((pr) => {
                    try { return JSON.parse(pr.data); } catch { return null; }
                }).filter(Boolean);
                emitOpenCodeMessage(mr.id, msg, parts, rawEvents);
            }
        } finally {
            try { db.close(); } catch {}
        }
        return { rawEvents, skippedLines: 0 };
    }

    const storageRoot = session.storageRoot || dirname(dirname(dirname(session.filePath)));
    const msgDir = join(storageRoot, "message", session.sessionId);
    if (!existsSync(msgDir)) return { rawEvents, skippedLines: 0 };

    const msgFiles = (await readdir(msgDir)).filter((f) => f.endsWith(".json")).sort();
    for (const mf of msgFiles) {
        let msg;
        try {
            msg = JSON.parse(await readFile(join(msgDir, mf), "utf8"));
        } catch {
            continue;
        }
        const msgId = msg.id || basename(mf, ".json");
        const partDir = join(storageRoot, "part", msgId);
        const parts = [];
        if (existsSync(partDir)) {
            const pFiles = (await readdir(partDir)).filter((f) => f.endsWith(".json")).sort();
            for (const pf of pFiles) {
                try {
                    parts.push(JSON.parse(await readFile(join(partDir, pf), "utf8")));
                } catch {
                    // skip
                }
            }
        }
        emitOpenCodeMessage(msgId, msg, parts, rawEvents);
    }
    return { rawEvents, skippedLines: 0 };
}

// ---------------------------------------------------------------------------
// 5 & 6. Cline & Roo Code (VS Code globalStorage/*/tasks/<id>/api_conversation_history.json)
// ---------------------------------------------------------------------------
async function indexClineFamily(kind, extensionId, tasksRoot) {
    const root = tasksRoot || join(getAppConfigBase("Code"), "globalStorage", extensionId, "tasks");
    const out = [];
    if (!existsSync(root)) return out;
    let dirs;
    try {
        dirs = await readdir(root, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const d of dirs) {
        if (!d.isDirectory() || d.name.startsWith("_")) continue;
        const filePath = join(root, d.name, "api_conversation_history.json");
        if (!existsSync(filePath)) continue;
        try {
            const st = await stat(filePath);
            if (st.size > 2) out.push({ kind, id: d.name, dirPath: join(root, d.name), filePath, size: st.size, mtimeMs: st.mtimeMs });
        } catch {
            // skip
        }
    }
    return out;
}

async function hydrateClineFamily(item, source, sourceLabel) {
    let title = "";
    let cwd = "";
    let model = "";
    const metaPath = join(item.dirPath, "history_item.json");
    if (existsSync(metaPath)) {
        try {
            const meta = JSON.parse(await readFile(metaPath, "utf8"));
            if (meta.task) title = cleanText(meta.task, "");
            if (meta.workspace) cwd = meta.workspace;
            if (meta.modelId) model = meta.modelId;
        } catch {
            // optional
        }
    }
    if (!title) {
        try {
            const arr = JSON.parse(await readFile(item.filePath, "utf8"));
            if (Array.isArray(arr)) {
                const firstUser = arr.find((m) => m?.role === "user");
                if (firstUser) title = cleanText(stringifyOutput(firstUser.content), "");
            }
        } catch {
            // ignore
        }
    }
    return {
        key: makeSessionKey(source, item.id),
        source,
        sourceLabel,
        clientName: source,
        sessionId: item.id,
        title: title || item.id,
        cwd,
        repository: "",
        branch: "",
        model,
        filePath: item.filePath,
        fileSize: item.size,
        createdAt: new Date(item.mtimeMs).toISOString(),
        updatedAt: new Date(item.mtimeMs).toISOString(),
        updatedAtMs: item.mtimeMs,
    };
}

async function convertAnthropicMessagesJson(session) {
    const arr = JSON.parse(await readFile(session.filePath, "utf8"));
    const rawEvents = [];
    if (!Array.isArray(arr)) return { rawEvents, skippedLines: 0 };
    for (const msg of arr) {
        if (!msg || typeof msg !== "object") continue;
        if (msg.role === "user") {
            if (typeof msg.content === "string") {
                if (msg.content.trim()) rawEvents.push({ type: "user.message", data: { content: msg.content } });
            } else if (Array.isArray(msg.content)) {
                const texts = [];
                for (const b of msg.content) {
                    if (b?.type === "tool_result" && b.tool_use_id) {
                        rawEvents.push({
                            type: "tool.execution_complete",
                            data: b.is_error
                                ? { toolCallId: b.tool_use_id, success: false, error: { message: stringifyOutput(b.content) || "Tool error" } }
                                : { toolCallId: b.tool_use_id, success: true, result: { content: stringifyOutput(b.content) } },
                        });
                    } else if (b?.type === "text" && typeof b.text === "string") {
                        texts.push(b.text);
                    }
                }
                const joined = texts.join("\n").trim();
                if (joined) rawEvents.push({ type: "user.message", data: { content: joined } });
            }
        } else if (msg.role === "assistant") {
            const texts = [];
            const toolUses = [];
            if (typeof msg.content === "string") texts.push(msg.content);
            else if (Array.isArray(msg.content)) {
                for (const b of msg.content) {
                    if (b?.type === "text" && typeof b.text === "string") texts.push(b.text);
                    else if (b?.type === "tool_use" && b.id && b.name) {
                        toolUses.push({ toolCallId: b.id, name: b.name, ...(b.input !== undefined ? { arguments: b.input } : {}) });
                    }
                }
            }
            const joined = texts.join("\n").trim();
            if (joined || toolUses.length) {
                rawEvents.push({
                    type: "assistant.message",
                    data: { messageId: randomUUID(), content: joined, ...(toolUses.length ? { toolRequests: toolUses } : {}) },
                });
                for (const tu of toolUses) {
                    rawEvents.push({ type: "tool.execution_start", data: { toolCallId: tu.toolCallId, toolName: tu.name, ...(tu.arguments !== undefined ? { arguments: tu.arguments } : {}) } });
                }
            }
        }
    }
    return { rawEvents, skippedLines: 0 };
}

// ---------------------------------------------------------------------------
// 7. Cursor (globalStorage/state.vscdb -> cursorDiskKV, read-only via node:sqlite)
// ---------------------------------------------------------------------------
async function indexCursor(cursorUserDir = getAppConfigBase("Cursor")) {
    const dbPath = join(cursorUserDir, "globalStorage", "state.vscdb");
    if (!existsSync(dbPath)) return [];

    const out = [];
    let db;
    try {
        db = await openReadOnlySqlite(dbPath);
        if (!db) return [];
        const rows = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'").all();
        for (const row of rows) {
            try {
                const data = JSON.parse(row.value);
                const composerId = data.composerId || row.key.slice("composerData:".length);
                const mtimeMs = data.lastUpdatedAt || data.createdAt || Date.now();
                const headers = Array.isArray(data.fullConversationHeadersOnly) ? data.fullConversationHeadersOnly : [];
                const legacyConv = Array.isArray(data.conversation) ? data.conversation : [];
                if (!headers.length && !legacyConv.length) continue;
                out.push({
                    kind: "cursor",
                    id: composerId,
                    dbPath,
                    filePath: dbPath,
                    title: cleanText(data.name || composerId, composerId),
                    cwd: uriToLocalPath(data.workspaceUri),
                    model: data.modelConfig?.modelName || "",
                    size: Buffer.byteLength(row.value, "utf8"),
                    createdAt: data.createdAt ? new Date(data.createdAt).toISOString() : new Date(mtimeMs).toISOString(),
                    mtimeMs,
                });
            } catch {
                // skip corrupt row
            }
        }
    } catch {
        return [];
    } finally {
        try { db?.close(); } catch {}
    }
    return out;
}

async function hydrateCursor(item) {
    return {
        key: makeSessionKey("cursor", item.id),
        source: "cursor",
        sourceLabel: "Cursor",
        clientName: "cursor",
        sessionId: item.id,
        title: item.title,
        cwd: item.cwd,
        repository: "",
        branch: "",
        model: item.model,
        filePath: item.dbPath,
        dbPath: item.dbPath,
        fileSize: item.size,
        deletable: false,
        createdAt: item.createdAt,
        updatedAt: new Date(item.mtimeMs).toISOString(),
        updatedAtMs: item.mtimeMs,
    };
}

async function convertCursor(session) {
    const rawEvents = [];
    const dbPath = session.dbPath || session.filePath;
    const db = await openReadOnlySqlite(dbPath);
    if (!db) throw new Error("node:sqlite is unavailable in this Node.js runtime.");
    try {
        const headerRow = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`composerData:${session.sessionId}`);
        if (!headerRow) return { rawEvents, skippedLines: 0 };
        const composer = JSON.parse(headerRow.value);
        const headers = Array.isArray(composer.fullConversationHeadersOnly) ? composer.fullConversationHeadersOnly : [];
        const getBubble = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");

        const bubbles = headers.length
            ? headers.map((h) => {
                const row = getBubble.get(`bubbleId:${session.sessionId}:${h.bubbleId}`);
                return row ? JSON.parse(row.value) : null;
            }).filter(Boolean)
            : (Array.isArray(composer.conversation) ? composer.conversation : []);

        for (const b of bubbles) {
            const text = typeof b.text === "string" ? b.text : "";
            if (b.type === 1) {
                if (text.trim()) rawEvents.push({ type: "user.message", data: { content: text } });
            } else if (b.type === 2) {
                const tf = b.toolFormerData;
                if (tf && tf.name) {
                    const toolCallId = tf.toolCallId || b.bubbleId || randomUUID();
                    const args = safeJsonParse(tf.rawArgs ?? tf.params);
                    rawEvents.push({
                        type: "assistant.message",
                        data: { messageId: b.bubbleId || randomUUID(), content: text, toolRequests: [{ toolCallId, name: tf.name, ...(args !== undefined ? { arguments: args } : {}) }] },
                    });
                    rawEvents.push({ type: "tool.execution_start", data: { toolCallId, toolName: tf.name, ...(args !== undefined ? { arguments: args } : {}) } });
                    const ok = tf.status !== "error" && !tf.error;
                    rawEvents.push({
                        type: "tool.execution_complete",
                        data: ok
                            ? { toolCallId, success: true, result: { content: stringifyOutput(tf.result ?? "") } }
                            : { toolCallId, success: false, error: { message: stringifyOutput(tf.error || "Tool failed") } },
                    });
                } else if (text.trim()) {
                    rawEvents.push({ type: "assistant.message", data: { messageId: b.bubbleId || randomUUID(), content: text } });
                }
            }
        }
    } finally {
        try { db.close(); } catch {}
    }
    return { rawEvents, skippedLines: 0 };
}

// ---------------------------------------------------------------------------
// 8. AWS Kiro CLI (~/.local/share/kiro-cli/data.sqlite3 conversations_v2)
// ---------------------------------------------------------------------------
function getKiroDbPath() {
    const candidates = [
        join(homedir(), ".local", "share", "kiro-cli", "data.sqlite3"),
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "kiro-cli", "data.sqlite3") : "",
        join(homedir(), ".kiro", "data.sqlite3"),
    ].filter(Boolean);
    return candidates.find((p) => existsSync(p)) || candidates[0];
}

async function indexKiro(dbPath = getKiroDbPath()) {
    if (!dbPath || !existsSync(dbPath)) return [];

    const out = [];
    let db;
    try {
        db = await openReadOnlySqlite(dbPath);
        if (!db) return [];
        const rows = db.prepare("SELECT key, conversation_id, value, created_at, updated_at FROM conversations_v2").all();
        for (const row of rows) {
            try {
                const data = JSON.parse(row.value);
                const history = Array.isArray(data.history) ? data.history : [];
                if (!history.length) continue;
                let title = data.latest_summary || "";
                if (!title) {
                    const firstPrompt = history[0]?.user?.content?.Prompt?.prompt;
                    if (typeof firstPrompt === "string") title = cleanText(firstPrompt, "");
                }
                const mtimeMs = Number(row.updated_at) || Number(row.created_at) || Date.now();
                out.push({
                    kind: "kiro",
                    id: row.conversation_id,
                    dbPath,
                    filePath: dbPath,
                    title: cleanText(title, row.conversation_id),
                    cwd: row.key || "",
                    model: data.model_info?.model_name || data.model_info?.model_id || "",
                    size: Buffer.byteLength(row.value, "utf8"),
                    createdAt: row.created_at ? new Date(Number(row.created_at)).toISOString() : new Date(mtimeMs).toISOString(),
                    mtimeMs,
                });
            } catch {
                // skip
            }
        }
    } catch {
        return [];
    } finally {
        try { db?.close(); } catch {}
    }
    return out;
}

async function hydrateKiro(item) {
    return {
        key: makeSessionKey("kiro", item.id),
        source: "kiro",
        sourceLabel: "Kiro",
        clientName: "kiro",
        sessionId: item.id,
        title: item.title,
        cwd: item.cwd,
        repository: "",
        branch: "",
        model: item.model,
        filePath: item.dbPath,
        dbPath: item.dbPath,
        fileSize: item.size,
        deletable: false,
        createdAt: item.createdAt,
        updatedAt: new Date(item.mtimeMs).toISOString(),
        updatedAtMs: item.mtimeMs,
    };
}

async function convertKiro(session) {
    const rawEvents = [];
    const db = await openReadOnlySqlite(session.dbPath || session.filePath);
    if (!db) throw new Error("node:sqlite is unavailable in this Node.js runtime.");
    try {
        const row = db.prepare("SELECT value FROM conversations_v2 WHERE conversation_id = ?").get(session.sessionId);
        if (!row) return { rawEvents, skippedLines: 0 };
        const data = JSON.parse(row.value);
        const history = Array.isArray(data.history) ? data.history : [];
        for (const turn of history) {
            const promptText = turn?.user?.content?.Prompt?.prompt;
            if (typeof promptText === "string" && promptText.trim()) {
                rawEvents.push({ type: "user.message", data: { content: promptText } });
            }
            const toolResults = turn?.user?.content?.ToolUseResults?.tool_use_results;
            if (Array.isArray(toolResults)) {
                for (const tr of toolResults) {
                    const toolCallId = tr.tool_use_id;
                    if (!toolCallId) continue;
                    const ok = tr.status !== "Error";
                    rawEvents.push({
                        type: "tool.execution_complete",
                        data: ok
                            ? { toolCallId, success: true, result: { content: stringifyOutput(tr.content) } }
                            : { toolCallId, success: false, error: { message: stringifyOutput(tr.content) || "Tool error" } },
                    });
                }
            }
            const asst = turn?.assistant;
            if (asst?.Response) {
                const text = stringifyOutput(asst.Response.content);
                if (text.trim()) rawEvents.push({ type: "assistant.message", data: { messageId: asst.Response.message_id || randomUUID(), content: text } });
            } else if (asst?.ToolUse) {
                const text = stringifyOutput(asst.ToolUse.content);
                const uses = Array.isArray(asst.ToolUse.tool_uses) ? asst.ToolUse.tool_uses : [];
                const toolRequests = uses.map((u) => ({
                    toolCallId: u.id || randomUUID(),
                    name: u.name || "kiro_tool",
                    ...(u.args !== undefined ? { arguments: u.args } : {}),
                }));
                rawEvents.push({
                    type: "assistant.message",
                    data: { messageId: asst.ToolUse.message_id || randomUUID(), content: text, ...(toolRequests.length ? { toolRequests } : {}) },
                });
                for (const tr of toolRequests) {
                    rawEvents.push({ type: "tool.execution_start", data: { toolCallId: tr.toolCallId, toolName: tr.name, ...(tr.arguments !== undefined ? { arguments: tr.arguments } : {}) } });
                }
            }
        }
    } finally {
        try { db.close(); } catch {}
    }
    return { rawEvents, skippedLines: 0 };
}

// ---------------------------------------------------------------------------
// Unified Extra Provider Registry API
// ---------------------------------------------------------------------------
export function getExtraSessionRoots() {
    const deleteRoots = [
        resolve(homedir(), ".gemini", "tmp"),
        resolve(homedir(), ".gemini", "antigravity", "brain"),
        resolve(process.env.CODEBUDDY_CONFIG_DIR || resolve(homedir(), ".codebuddy"), "projects"),
        ...getOpenCodeDataDirs().map((d) => resolve(d, "storage")),
        ...(process.env.APPDATA ? [
            resolve(process.env.APPDATA, "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "tasks"),
            resolve(process.env.APPDATA, "Code", "User", "globalStorage", "rooveterinaryinc.roo-cline", "tasks"),
        ] : []),
        resolve(homedir(), "Library", "Application Support", "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "tasks"),
        resolve(homedir(), "Library", "Application Support", "Code", "User", "globalStorage", "rooveterinaryinc.roo-cline", "tasks"),
        resolve(homedir(), ".config", "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "tasks"),
        resolve(homedir(), ".config", "Code", "User", "globalStorage", "rooveterinaryinc.roo-cline", "tasks"),
    ];

    const revealOnlyRoots = [
        resolve(getAppConfigBase("Cursor"), "globalStorage"),
        ...getOpenCodeDataDirs().map((d) => resolve(d)),
        resolve(homedir(), ".local", "share", "kiro-cli"),
        ...(process.env.LOCALAPPDATA ? [resolve(process.env.LOCALAPPDATA, "kiro-cli")] : []),
        resolve(homedir(), ".kiro"),
    ];

    return {
        deleteRoots: [...new Set(deleteRoots)],
        revealRoots: [...new Set([...deleteRoots, ...revealOnlyRoots])],
    };
}

export async function indexAllExtraProviders() {
    const [gemini, antigravity, codebuddy, opencode, cline, roo, cursor, kiro] = await Promise.all([
        indexGemini(),
        indexAntigravity(),
        indexCodeBuddy(),
        indexOpenCode(),
        indexClineFamily("cline", "saoudrizwan.claude-dev"),
        indexClineFamily("roo-code", "rooveterinaryinc.roo-cline"),
        indexCursor(),
        indexKiro(),
    ]);
    return [...gemini, ...antigravity, ...codebuddy, ...opencode, ...cline, ...roo, ...cursor, ...kiro];
}

export async function hydrateExtraEntry(item) {
    switch (item.kind) {
        case "gemini": return hydrateGemini(item);
        case "antigravity": return hydrateAntigravity(item);
        case "codebuddy": return hydrateCodeBuddy(item);
        case "opencode": return hydrateOpenCode(item);
        case "cline": return hydrateClineFamily(item, "cline", "Cline");
        case "roo-code": return hydrateClineFamily(item, "roo-code", "Roo Code");
        case "cursor": return hydrateCursor(item);
        case "kiro": return hydrateKiro(item);
        default: return null;
    }
}

export async function convertExtraSession(session, opts = {}) {
    switch (session.source) {
        case "gemini": return convertGemini(session, opts);
        case "antigravity": return convertAntigravity(session, opts);
        case "codebuddy": return convertCodeBuddy(session, opts);
        case "opencode": return convertOpenCode(session, opts);
        case "cline":
        case "roo-code": return convertAnthropicMessagesJson(session, opts);
        case "cursor": return convertCursor(session, opts);
        case "kiro": return convertKiro(session, opts);
        default: return null;
    }
}

// Export individual adapters for direct unit testing with synthetic fixtures.
export const extraProviderAdapters = {
    indexGemini, hydrateGemini, convertGemini,
    indexAntigravity, hydrateAntigravity, convertAntigravity,
    indexCodeBuddy, hydrateCodeBuddy, convertCodeBuddy,
    indexOpenCode, hydrateOpenCode, convertOpenCode,
    indexClineFamily, hydrateClineFamily, convertAnthropicMessagesJson,
    indexCursor, hydrateCursor, convertCursor,
    indexKiro, hydrateKiro, convertKiro,
};
