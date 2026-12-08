import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { makeSessionKey } from "../state.mjs";
import { cleanText, getAppConfigBase, openReadOnlySqlite, safeJsonParse, stringifyOutput, uriToLocalPath } from "./shared.mjs";

export const id = "cursor";
export const label = "Cursor";

export function getRoots() {
    return {
        deleteRoots: [],
        revealRoots: [resolve(getAppConfigBase("Cursor"), "globalStorage")],
    };
}

export async function index(cursorUserDir = getAppConfigBase("Cursor")) {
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
                    kind: id,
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

export async function hydrate(item) {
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

export async function convert(session) {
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
