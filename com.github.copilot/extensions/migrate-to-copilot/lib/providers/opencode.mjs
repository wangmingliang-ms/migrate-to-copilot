import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { makeSessionKey } from "../state.mjs";
import {
    cleanText,
    isSafePathSegment,
    openReadOnlySqlite,
    resolveConfinedPath,
    resolveRealRoots,
    stringifyOutput,
} from "./shared.mjs";

export const id = "opencode";
export const sources = ["opencode"];
export const label = "OpenCode";

function getOpenCodeDataDirs() {
    const dirs = [];
    if (process.env.XDG_DATA_HOME) dirs.push(join(process.env.XDG_DATA_HOME, "opencode"));
    dirs.push(join(homedir(), ".local", "share", "opencode"));
    if (process.env.LOCALAPPDATA) dirs.push(join(process.env.LOCALAPPDATA, "opencode"));
    return [...new Set(dirs)];
}

function getOpenCodeStorageRoot() {
    const dirs = getOpenCodeDataDirs();
    for (const d of dirs) {
        const p = join(d, "storage");
        if (existsSync(p)) return p;
    }
    return join(dirs[0], "storage");
}

function getOpenCodeDbPath() {
    const dirs = getOpenCodeDataDirs();
    for (const d of dirs) {
        const p = join(d, "opencode.db");
        if (existsSync(p)) return p;
    }
    return join(dirs[0], "opencode.db");
}

export function getRoots() {
    const dirs = getOpenCodeDataDirs();
    return {
        deleteRoots: [],
        revealRoots: dirs.map((d) => resolve(d)),
    };
}

export function getDeletePlan() {
    return {
        kind: "unsupported",
        reason: "Deleting OpenCode sessions is not supported to protect shared database and message storage.",
    };
}

// OpenCode V2 (0.0.0-dev-*) oturumlari session_v2 tablosuna tasindi; eski kurulumda yalniz session var.
// Kolonlar (id, directory, title, time_created, time_updated, time_archived) iki tabloda da ayni.
function sessionTable(db) {
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session','session_v2')").all().map((r) => r.name);
    return names.includes("session_v2") ? "session_v2" : "session";
}

async function indexSqlite(dbPath = getOpenCodeDbPath()) {
    if (!dbPath) return [];
    const realRoots = await resolveRealRoots([dirname(resolve(dbPath))]);
    const ok = await resolveConfinedPath(dbPath, realRoots, { kind: "file" });
    if (!ok) return [];
    const canonicalDbPath = ok.realPath;

    const out = [];
    let db;
    try {
        db = await openReadOnlySqlite(canonicalDbPath);
        if (!db) return [];
        const rows = db.prepare(`SELECT id, directory, title, time_created, time_updated, time_archived FROM ${sessionTable(db)} WHERE time_archived IS NULL`).all();
        for (const row of rows) {
            const mtimeMs = Number(row.time_updated) || Number(row.time_created) || Date.now();
            out.push({
                kind: id,
                isSqlite: true,
                id: row.id,
                filePath: canonicalDbPath,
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

export async function index({ storageRoot = getOpenCodeStorageRoot(), dbPath = getOpenCodeDbPath() } = {}) {
    const out = [];
    const sqliteItems = await indexSqlite(dbPath);
    const sqliteIds = new Set(sqliteItems.map((i) => i.id));
    out.push(...sqliteItems);

    const realRoots = await resolveRealRoots([storageRoot]);
    if (!realRoots.length) return out;
    const sessRoot = join(storageRoot, "session");
    if (!existsSync(sessRoot)) return out;
    let projectDirs;
    try {
        projectDirs = await readdir(sessRoot, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const dir of projectDirs) {
        if (!dir.isDirectory() || dir.isSymbolicLink()) continue;
        const projPath = join(sessRoot, dir.name);
        let files;
        try {
            files = await readdir(projPath, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const f of files) {
            if (!f.isFile() || f.isSymbolicLink() || !f.name.endsWith(".json")) continue;
            const sessionId = basename(f.name, ".json");
            if (!isSafePathSegment(sessionId) || sqliteIds.has(sessionId)) continue;
            const ok = await resolveConfinedPath(join(projPath, f.name), realRoots, { kind: "file" });
            if (ok && ok.st.size > 0) {
                out.push({ kind: id, isSqlite: false, id: sessionId, storageRoot: realRoots[0].realRoot, filePath: ok.realPath, size: ok.st.size, mtimeMs: ok.st.mtimeMs });
            }
        }
    }
    return out;
}

export async function hydrate(item) {
    if (item.isSqlite) {
        return {
            key: makeSessionKey(id, item.id),
            source: id,
            sourceLabel: label,
            clientName: id,
            sessionId: item.id,
            title: item.title,
            cwd: item.cwd,
            repository: "",
            branch: "",
            model: "",
            filePath: item.filePath,
            isSqlite: true,
            deletable: false,
            fileSize: item.size,
            createdAt: item.createdAt,
            updatedAt: new Date(item.mtimeMs).toISOString(),
            updatedAtMs: item.mtimeMs,
        };
    }
    const raw = JSON.parse(await readFile(item.filePath, "utf8"));
    const header = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    // Use the indexed filename as the authoritative sessionId so a conflicting header id cannot redirect message lookups.
    const sessionId = item.id || basename(item.filePath, ".json");
    const updatedAtMs = header.time?.updated || item.mtimeMs;
    const createdAt = header.time?.created ? new Date(header.time.created).toISOString() : new Date(updatedAtMs).toISOString();
    return {
        key: makeSessionKey(id, sessionId),
        source: id,
        sourceLabel: label,
        clientName: id,
        sessionId,
        title: cleanText(header.title || sessionId, sessionId),
        cwd: typeof header.directory === "string" ? header.directory : "",
        repository: "",
        branch: "",
        model: "",
        filePath: item.filePath,
        storageRoot: item.storageRoot,
        isSqlite: false,
        deletable: false,
        fileSize: item.size,
        createdAt,
        updatedAt: new Date(updatedAtMs).toISOString(),
        updatedAtMs,
    };
}

function emitOpenCodeMessage(msgId, msg, parts, emit) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    if (msg.role === "user") {
        const texts = parts.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text);
        const joined = texts.join("\n").trim();
        if (joined) emit({ type: "user.message", data: { content: joined } });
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
            emit({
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
            emit({
                type: "tool.execution_start",
                data: { toolCallId: tr.toolCallId, toolName: tr.name, ...(tr.arguments !== undefined ? { arguments: tr.arguments } : {}) },
            });
            const ok = tp.state?.status !== "error" && !tp.state?.error;
            emit({
                type: "tool.execution_complete",
                data: ok
                    ? { toolCallId: tr.toolCallId, success: true, result: { content: stringifyOutput(tp.state?.output ?? "") } }
                    : { toolCallId: tr.toolCallId, success: false, error: { message: stringifyOutput(tp.state?.error || "Tool failed") } },
            });
        }
    }
}

export async function streamEvents(session, _options, counters, emit, signal) {
    if (session.isSqlite || (session.filePath && session.filePath.endsWith(".db"))) {
        const db = await openReadOnlySqlite(session.filePath);
        if (!db) throw new Error("node:sqlite is unavailable in this Node.js runtime.");
        try {
            // V2: mesajlar session_message/session_part'ta; eski semada message/part.
            if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='session_message'").get().n > 0) {
                const v2Rows = db.prepare("SELECT id, type, data FROM session_message WHERE session_id = ? AND type IN ('user','assistant') ORDER BY seq ASC, id ASC").all(session.sessionId);
                const v2PartStmt = db.prepare("SELECT type, call_id, data FROM session_part WHERE message_id = ? AND type IN ('text','tool') ORDER BY ordinal ASC");
                for (const mr of v2Rows) {
                    if (signal?.aborted) break;
                    let d;
                    try { d = JSON.parse(mr.data); } catch { if (counters) counters.skippedLines += 1; continue; }
                    if (!d || typeof d !== "object" || Array.isArray(d)) { if (counters) counters.skippedLines += 1; continue; }
                    const parts = [];
                    for (const pr of v2PartStmt.all(mr.id)) {
                        let p;
                        try { p = JSON.parse(pr.data); } catch { if (counters) counters.skippedLines += 1; continue; }
                        if (!p || typeof p !== "object" || Array.isArray(p)) { if (counters) counters.skippedLines += 1; continue; }
                        if (pr.type === "text" && typeof p.text === "string") parts.push({ type: "text", text: p.text });
                        else if (pr.type === "tool") parts.push({ type: "tool", callID: pr.call_id || p.id, tool: p.name || "opencode_tool", state: { ...(p.state?.input !== undefined ? { input: p.state.input } : {}), ...(p.state?.content !== undefined ? { output: p.state.content } : {}), ...(p.state?.status ? { status: p.state.status } : {}), ...(p.state?.status === "error" && p.state?.content ? { error: p.state.content } : {}) } });
                    }
                    // Kullanici metni session_message.data.text'te tutulur; asistan metni session_part'ta.
                    if (mr.type === "user" && typeof d.text === "string" && d.text && !parts.some((p) => p.type === "text")) parts.unshift({ type: "text", text: d.text });
                    // model alani SDK semasinda string; V2'de {id,providerID,variant} nesnesi gelir.
                    emitOpenCodeMessage(mr.id, { role: mr.type, modelID: typeof d.model === "string" ? d.model : d.model?.id }, parts, emit);
                }
                return;
            }
            const msgRows = db.prepare("SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC").all(session.sessionId);
            const partStmt = db.prepare("SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC, id ASC");
            for (const mr of msgRows) {
                if (signal?.aborted) break;
                let msg;
                try { msg = JSON.parse(mr.data); } catch { if (counters) counters.skippedLines += 1; continue; }
                if (!msg || typeof msg !== "object" || Array.isArray(msg)) { if (counters) counters.skippedLines += 1; continue; }
                const parts = [];
                for (const pr of partStmt.all(mr.id)) {
                    try {
                        const parsed = JSON.parse(pr.data);
                        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) parts.push(parsed);
                        else if (counters) counters.skippedLines += 1;
                    } catch {
                        if (counters) counters.skippedLines += 1;
                    }
                }
                emitOpenCodeMessage(mr.id, msg, parts, emit);
            }
        } finally {
            try { db.close(); } catch {}
        }
        return;
    }

    if (!isSafePathSegment(session.sessionId)) return;
    const storageRoot = session.storageRoot || dirname(dirname(dirname(session.filePath)));
    const realRoots = await resolveRealRoots([storageRoot]);
    if (!realRoots.length) return;

    const msgDirOk = await resolveConfinedPath(join(storageRoot, "message", session.sessionId), realRoots, { kind: "dir" });
    if (!msgDirOk) return;

    let msgEntries;
    try {
        msgEntries = await readdir(msgDirOk.realPath, { withFileTypes: true });
    } catch {
        return;
    }
    const msgFiles = msgEntries.filter((f) => f.isFile() && !f.isSymbolicLink() && f.name.endsWith(".json")).map((f) => f.name).sort();
    for (const mf of msgFiles) {
        if (signal?.aborted) break;
        const msgFileOk = await resolveConfinedPath(join(msgDirOk.realPath, mf), realRoots, { kind: "file" });
        if (!msgFileOk) continue;
        let msg;
        try {
            msg = JSON.parse(await readFile(msgFileOk.realPath, "utf8"));
        } catch {
            if (counters) counters.skippedLines += 1;
            continue;
        }
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
            if (counters) counters.skippedLines += 1;
            continue;
        }
        // Authoritative message ID comes from the filename; skip conflicting IDs to prevent cross-message part reads.
        const msgId = basename(mf, ".json");
        if (!isSafePathSegment(msgId) || (typeof msg.id === "string" && msg.id && msg.id !== msgId)) continue;
        const parts = [];
        const partDirOk = await resolveConfinedPath(join(storageRoot, "part", msgId), realRoots, { kind: "dir" });
        if (partDirOk) {
            let pEntries = [];
            try {
                pEntries = await readdir(partDirOk.realPath, { withFileTypes: true });
            } catch {
                pEntries = [];
            }
            const pFiles = pEntries.filter((f) => f.isFile() && !f.isSymbolicLink() && f.name.endsWith(".json")).map((f) => f.name).sort();
            for (const pf of pFiles) {
                const partFileOk = await resolveConfinedPath(join(partDirOk.realPath, pf), realRoots, { kind: "file" });
                if (!partFileOk) continue;
                try {
                    const parsed = JSON.parse(await readFile(partFileOk.realPath, "utf8"));
                    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) parts.push(parsed);
                    else if (counters) counters.skippedLines += 1;
                } catch {
                    if (counters) counters.skippedLines += 1;
                }
            }
        }
        emitOpenCodeMessage(msgId, msg, parts, emit);
    }
}
