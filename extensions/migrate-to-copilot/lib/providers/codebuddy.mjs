import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { makeSessionKey } from "../state.mjs";
import { cleanText, safeJsonParse, streamJsonl, stringifyOutput, validateRealFileUnderRoot } from "./shared.mjs";

export const id = "codebuddy";
export const label = "CodeBuddy";

export function getRoots() {
    const root = resolve(process.env.CODEBUDDY_CONFIG_DIR || resolve(homedir(), ".codebuddy"), "projects");
    return { deleteRoots: [root], revealRoots: [root] };
}

export async function index(root = join(process.env.CODEBUDDY_CONFIG_DIR || join(homedir(), ".codebuddy"), "projects")) {
    const out = [];
    if (!existsSync(root)) return out;
    let projectDirs;
    try {
        projectDirs = await readdir(root, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const dir of projectDirs) {
        if (!dir.isDirectory() || dir.isSymbolicLink()) continue;
        const projPath = join(root, dir.name);
        let files;
        try {
            files = await readdir(projPath, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const f of files) {
            if (!f.isFile() || f.isSymbolicLink() || !f.name.endsWith(".jsonl")) continue;
            const ok = await validateRealFileUnderRoot(join(projPath, f.name), root);
            if (ok && ok.st.size > 0) {
                out.push({ kind: id, filePath: ok.realFile, size: ok.st.size, mtimeMs: ok.st.mtimeMs });
            }
        }
    }
    return out;
}

export async function hydrate(item) {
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
        key: makeSessionKey(id, sessionId),
        source: id,
        sourceLabel: label,
        clientName: id,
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

export async function convert(session, { signal } = {}) {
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
