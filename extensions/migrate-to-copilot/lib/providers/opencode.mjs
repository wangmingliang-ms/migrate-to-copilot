import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { makeSessionKey } from "../state.mjs";
import { cleanText, openReadOnlySqlite, stringifyOutput, validateRealFileUnderRoot } from "./shared.mjs";

export const id = "opencode";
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
        deleteRoots: dirs.map((d) => resolve(d, "storage")),
        revealRoots: dirs.map((d) => resolve(d)),
    };
}

async function indexSqlite(dbPath = getOpenCodeDbPath()) {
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
                kind: id,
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

export async function index(storageRoot = getOpenCodeStorageRoot(), dbPath = getOpenCodeDbPath()) {
    const out = [];
    const sqliteItems = await indexSqlite(dbPath);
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
            if (sqliteIds.has(sessionId)) continue;
            const ok = await validateRealFileUnderRoot(join(projPath, f.name), storageRoot);
            if (ok && ok.st.size > 0) {
                out.push({ kind: id, isSqlite: false, id: sessionId, storageRoot, filePath: ok.realFile, size: ok.st.size, mtimeMs: ok.st.mtimeMs });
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
        key: makeSessionKey(id, sessionId),
        source: id,
        sourceLabel: label,
        clientName: id,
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

export async function convert(session) {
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
