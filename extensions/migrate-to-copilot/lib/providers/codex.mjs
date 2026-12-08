import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { makeSessionKey } from "../state.mjs";
import {
    buildImageBlob,
    cleanText,
    collectFilesRecursive,
    extractTextFromBlocks,
    parseJsonLines,
    readHeadAndTail,
    safeJsonParse,
    streamJsonlStrict,
    stringifyOutput,
    stripWindowsExtendedPrefix,
    validateRealFileUnderRoot,
} from "./shared.mjs";

export const id = "codex";
export const label = "Codex";

const CODEX_WRAPPER_RE = /^\s*(#\s*AGENTS\.md instructions|<environment_context>|<INSTRUCTIONS>|<permissions instructions>)/i;

export function getRoots() {
    const root = resolve(homedir(), ".codex", "sessions");
    return { deleteRoots: [root], revealRoots: [root] };
}

export async function index(warnings = []) {
    const root = join(homedir(), ".codex", "sessions");
    const files = await collectFilesRecursive(root, (name) => name.endsWith(".jsonl"), [], warnings);
    const out = [];
    for (const filePath of files) {
        const ok = await validateRealFileUnderRoot(filePath, root);
        if (ok && ok.st.size > 0) {
            out.push({ kind: id, filePath: ok.realFile, size: ok.st.size, mtimeMs: ok.st.mtimeMs });
        }
    }
    return out;
}

export async function hydrate(item) {
    const { headText } = await readHeadAndTail(item.filePath, item.size);
    const records = parseJsonLines(headText, false);
    let sessionId = "";
    let cwd = "";
    let model = "";
    let createdAt = "";
    let title = "";
    let branch = "";

    for (const rec of records) {
        if (!createdAt && typeof rec.timestamp === "string") createdAt = rec.timestamp;
        const payload = rec.payload && typeof rec.payload === "object" ? rec.payload : {};
        if (rec.type === "session_meta") {
            if (payload.source && typeof payload.source === "object" && payload.source.subagent) {
                return null;
            }
            sessionId = payload.session_id || payload.id || sessionId;
            cwd = stripWindowsExtendedPrefix(payload.cwd || cwd);
            if (payload.timestamp) createdAt = payload.timestamp;
            if (payload.git?.branch) branch = payload.git.branch;
        } else if (rec.type === "turn_context") {
            if (!cwd && payload.cwd) cwd = stripWindowsExtendedPrefix(payload.cwd);
            if (!model && payload.model) model = payload.model;
        } else if (rec.type === "event_msg" && payload.type === "thread_settings_applied") {
            if (!model && payload.thread_settings?.model) model = payload.thread_settings.model;
        } else if (rec.type === "response_item" && payload.type === "message" && payload.role === "user" && !title) {
            const text = extractTextFromBlocks(payload.content);
            if (CODEX_WRAPPER_RE.test(text)) continue;
            const candidate = cleanText(text, "");
            if (candidate) title = candidate;
        }
    }

    if (!sessionId) {
        const match = basename(item.filePath).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
        sessionId = match ? match[1] : basename(item.filePath, ".jsonl");
    }

    return {
        key: makeSessionKey(id, sessionId),
        source: id,
        sourceLabel: label,
        clientName: id,
        sessionId,
        title: title || basename(item.filePath, ".jsonl"),
        cwd,
        repository: "",
        branch,
        model,
        filePath: item.filePath,
        fileSize: item.size,
        createdAt: createdAt || new Date(item.mtimeMs).toISOString(),
        updatedAt: new Date(item.mtimeMs).toISOString(),
        updatedAtMs: item.mtimeMs,
    };
}

function extractImagesFromCodexBlocks(content, includeImages, counters) {
    if (!Array.isArray(content) || !includeImages) return [];
    const attachments = [];
    let idx = 1;
    for (const block of content) {
        if (block?.type !== "input_image" && block?.type !== "image") continue;
        const url = typeof block.image_url === "string" ? block.image_url : block.image_url?.url;
        const match = typeof url === "string" ? url.match(/^data:([^;]+);base64,(.+)$/i) : null;
        if (!match) { counters.omittedImages += 1; continue; }
        const ext = match[1].split("/")[1] || "bin";
        const blob = buildImageBlob(match[1], match[2], `image-${idx}.${ext}`, counters);
        if (blob) { attachments.push(blob); idx += 1; }
    }
    return attachments;
}

export async function streamRecords(filePath, options, counters, emit, signal) {
    let currentModel = "";
    let currentTurnId = "";

    await streamJsonlStrict(filePath, (rec) => {
        const payload = rec.payload && typeof rec.payload === "object" ? rec.payload : {};
        if (rec.type === "turn_context") {
            if (payload.model) currentModel = payload.model;
            if (payload.turn_id) currentTurnId = payload.turn_id;
            return;
        }
        if (rec.type === "event_msg" && payload.type === "thread_settings_applied") {
            if (payload.thread_settings?.model) currentModel = payload.thread_settings.model;
            return;
        }
        if (rec.type !== "response_item") return;

        if (payload.type === "message") {
            if (payload.role === "user") {
                const text = extractTextFromBlocks(payload.content);
                if (text && CODEX_WRAPPER_RE.test(text)) return;
                const attachments = extractImagesFromCodexBlocks(payload.content, options.includeImages, counters);
                if (text || attachments.length > 0) {
                    emit({
                        type: "user.message",
                        data: {
                            content: text || "[image attachment]",
                            ...(attachments.length > 0 ? { attachments } : {}),
                        },
                    });
                }
            } else if (payload.role === "assistant") {
                const text = extractTextFromBlocks(payload.content);
                if (text) {
                    emit({
                        type: "assistant.message",
                        data: {
                            messageId: payload.id || randomUUID(),
                            content: text,
                            ...(currentModel ? { model: currentModel } : {}),
                            ...(currentTurnId ? { turnId: currentTurnId } : {}),
                        },
                    });
                }
            }
        } else if (payload.type === "function_call" || payload.type === "custom_tool_call") {
            const toolCallId = payload.call_id || payload.id || randomUUID();
            const toolName = payload.name || "codex_tool";
            const args = payload.type === "function_call"
                ? safeJsonParse(payload.arguments)
                : safeJsonParse(payload.input);
            emit({
                type: "assistant.message",
                data: {
                    messageId: payload.id || randomUUID(),
                    content: "",
                    ...(currentModel ? { model: currentModel } : {}),
                    ...(currentTurnId ? { turnId: currentTurnId } : {}),
                    toolRequests: [{ toolCallId, name: toolName, ...(args !== undefined ? { arguments: args } : {}) }],
                },
            });
            emit({
                type: "tool.execution_start",
                data: {
                    toolCallId,
                    toolName,
                    ...(args !== undefined ? { arguments: args } : {}),
                    ...(currentTurnId ? { turnId: currentTurnId } : {}),
                },
            });
        } else if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
            const toolCallId = payload.call_id;
            if (!toolCallId) return;
            const text = stringifyOutput(payload.output);
            emit({
                type: "tool.execution_complete",
                data: {
                    toolCallId,
                    success: true,
                    ...(currentTurnId ? { turnId: currentTurnId } : {}),
                    result: { content: text },
                },
            });
        }
    }, counters, signal);
}
