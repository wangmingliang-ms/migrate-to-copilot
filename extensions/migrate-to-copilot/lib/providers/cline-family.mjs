import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { makeSessionKey } from "../state.mjs";
import { cleanText, getAppConfigBase, stringifyOutput, validateRealFileUnderRoot } from "./shared.mjs";

export function getClineFamilyRoots(extensionId) {
    const roots = [
        ...(process.env.APPDATA ? [resolve(process.env.APPDATA, "Code", "User", "globalStorage", extensionId, "tasks")] : []),
        resolve(homedir(), "Library", "Application Support", "Code", "User", "globalStorage", extensionId, "tasks"),
        resolve(homedir(), ".config", "Code", "User", "globalStorage", extensionId, "tasks"),
    ];
    return { deleteRoots: roots, revealRoots: roots };
}

export async function indexClineFamily(kind, extensionId, tasksRoot) {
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
        if (!d.isDirectory() || d.isSymbolicLink() || d.name.startsWith("_")) continue;
        const filePath = join(root, d.name, "api_conversation_history.json");
        if (!existsSync(filePath)) continue;
        const ok = await validateRealFileUnderRoot(filePath, root);
        if (ok && ok.st.size > 2) {
            out.push({ kind, id: d.name, dirPath: join(root, d.name), filePath: ok.realFile, size: ok.st.size, mtimeMs: ok.st.mtimeMs });
        }
    }
    return out;
}

export async function hydrateClineFamily(item, source, sourceLabel) {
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

export async function convertAnthropicMessagesJson(session) {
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
                    rawEvents.push({
                        type: "tool.execution_start",
                        data: { toolCallId: tu.toolCallId, toolName: tu.name, ...(tu.arguments !== undefined ? { arguments: tu.arguments } : {}) },
                    });
                }
            }
        }
    }
    return { rawEvents, skippedLines: 0 };
}
