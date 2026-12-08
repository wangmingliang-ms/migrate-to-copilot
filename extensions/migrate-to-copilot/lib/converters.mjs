import { randomUUID } from "node:crypto";
import { convertExtraSession, getCoreStreamer } from "./providers/index.mjs";

const DEFAULT_MAX_TOOL_OUTPUT = 4000;

function truncateText(text, maxChars) {
    if (typeof text !== "string") return "";
    if (!maxChars || maxChars <= 0 || text.length <= maxChars) return text;
    const omitted = text.length - maxChars;
    return `${text.slice(0, maxChars)}\n... [truncated ${omitted} chars]`;
}

/**
 * Normalize & validate an event sequence so it strictly satisfies
 * session.history.importConversation batch validation:
 * - Every toolCallId in assistant.message.toolRequests has matching
 *   tool.execution_start and tool.execution_complete.
 * - Every assistant.message has a unique messageId.
 * - Tool calls are stripped when includeTools is false.
 */
function normalizeImportEvents(rawEvents, { includeTools = true, maxToolOutputChars = DEFAULT_MAX_TOOL_OUTPUT } = {}) {
    const events = [];
    const seenMessageIds = new Set();

    const startedTools = new Map();
    const completedTools = new Set();
    const requestedTools = new Set();

    function uniqueMsgId(candidate) {
        let id = typeof candidate === "string" && candidate.trim() ? candidate.trim() : randomUUID();
        if (seenMessageIds.has(id)) id = randomUUID();
        seenMessageIds.add(id);
        return id;
    }

    for (const ev of rawEvents) {
        if (ev.type === "user.message") {
            const content = typeof ev.data?.content === "string" ? ev.data.content : "";
            const attachments = Array.isArray(ev.data?.attachments) && ev.data.attachments.length > 0 ? ev.data.attachments : undefined;
            if (!content.trim() && !attachments) continue;
            events.push({
                type: "user.message",
                data: attachments ? { content: content || "[attachment]", attachments } : { content },
            });
        } else if (ev.type === "assistant.message") {
            const content = typeof ev.data?.content === "string" ? ev.data.content : "";
            const toolRequests = includeTools && Array.isArray(ev.data?.toolRequests) && ev.data.toolRequests.length > 0
                ? ev.data.toolRequests
                    .filter((tr) => tr && typeof tr.toolCallId === "string" && typeof tr.name === "string")
                    .map((tr) => {
                        requestedTools.add(tr.toolCallId);
                        const req = { toolCallId: tr.toolCallId, name: tr.name };
                        if (tr.arguments !== undefined) req.arguments = tr.arguments;
                        return req;
                    })
                : undefined;
            if (!content.trim() && (!toolRequests || toolRequests.length === 0)) continue;
            const data = {
                messageId: uniqueMsgId(ev.data?.messageId),
                content,
            };
            if (ev.data?.model) data.model = ev.data.model;
            if (ev.data?.turnId) data.turnId = ev.data.turnId;
            if (toolRequests && toolRequests.length > 0) data.toolRequests = toolRequests;
            events.push({ type: "assistant.message", data });
        } else if (ev.type === "tool.execution_start") {
            if (!includeTools) continue;
            const toolCallId = ev.data?.toolCallId;
            const toolName = ev.data?.toolName || "tool";
            if (!toolCallId || startedTools.has(toolCallId)) continue;
            if (!requestedTools.has(toolCallId)) {
                requestedTools.add(toolCallId);
                const req = { toolCallId, name: toolName };
                if (ev.data?.arguments !== undefined) req.arguments = ev.data.arguments;
                events.push({
                    type: "assistant.message",
                    data: {
                        messageId: uniqueMsgId(),
                        content: "",
                        ...(ev.data?.turnId ? { turnId: ev.data.turnId } : {}),
                        toolRequests: [req],
                    },
                });
            }
            const startData = { toolCallId, toolName };
            if (ev.data?.arguments !== undefined) startData.arguments = ev.data.arguments;
            if (ev.data?.turnId) startData.turnId = ev.data.turnId;
            startedTools.set(toolCallId, startData);
            events.push({ type: "tool.execution_start", data: startData });
        } else if (ev.type === "tool.execution_complete") {
            if (!includeTools) continue;
            const toolCallId = ev.data?.toolCallId;
            if (!toolCallId || completedTools.has(toolCallId)) continue;
            if (!startedTools.has(toolCallId)) continue;
            completedTools.add(toolCallId);
            const success = Boolean(ev.data?.success);
            const completeData = { toolCallId, success };
            if (ev.data?.turnId) completeData.turnId = ev.data.turnId;
            if (success) {
                completeData.result = {
                    content: truncateText(ev.data?.result?.content ?? "", maxToolOutputChars),
                };
            } else {
                completeData.error = {
                    message: truncateText(ev.data?.error?.message || "Tool execution failed", maxToolOutputChars),
                    ...(ev.data?.error?.code ? { code: String(ev.data.error.code) } : {}),
                };
            }
            events.push({ type: "tool.execution_complete", data: completeData });
        }
    }

    if (includeTools) {
        for (const [toolCallId, startData] of startedTools.entries()) {
            if (!completedTools.has(toolCallId)) {
                events.push({
                    type: "tool.execution_complete",
                    data: {
                        toolCallId,
                        success: false,
                        ...(startData.turnId ? { turnId: startData.turnId } : {}),
                        error: { message: "Tool call did not complete in original session." },
                    },
                });
            }
        }
        for (const ev of events) {
            if (ev.type === "assistant.message" && Array.isArray(ev.data.toolRequests)) {
                ev.data.toolRequests = ev.data.toolRequests.filter((tr) => startedTools.has(tr.toolCallId));
                if (ev.data.toolRequests.length === 0) delete ev.data.toolRequests;
            }
        }
    }

    return events.filter((ev) => !(ev.type === "assistant.message" && !ev.data.content && !ev.data.toolRequests?.length));
}

function formatPreviewItem(ev) {
    if (ev.type === "user.message") {
        const text = ev.data.content.length > 800 ? `${ev.data.content.slice(0, 800)}...` : ev.data.content;
        return { type: ev.type, text };
    }
    if (ev.type === "assistant.message") {
        const tools = ev.data.toolRequests?.length ? ` [${ev.data.toolRequests.map((t) => t.name).join(", ")}]` : "";
        const body = ev.data.content.length > 800 ? `${ev.data.content.slice(0, 800)}...` : ev.data.content;
        return { type: ev.type, model: ev.data.model, text: `${body}${tools}`.trim() };
    }
    if (ev.type === "tool.execution_start") {
        const argsStr = ev.data.arguments !== undefined ? JSON.stringify(ev.data.arguments) : "";
        return {
            type: ev.type,
            toolCallId: ev.data.toolCallId,
            toolName: ev.data.toolName,
            text: argsStr.length > 300 ? `${argsStr.slice(0, 300)}...` : argsStr || "(no arguments)",
        };
    }
    if (ev.type === "tool.execution_complete") {
        const raw = ev.data.success ? ev.data.result?.content || "(ok)" : `ERROR: ${ev.data.error?.message || "failed"}`;
        return {
            type: ev.type,
            toolCallId: ev.data.toolCallId,
            toolName: ev.data.success ? "result" : "error",
            text: raw.length > 400 ? `${raw.slice(0, 400)}...` : raw,
        };
    }
    return null;
}

function eventOverlapFingerprint(ev) {
    if (ev.type === "tool.execution_start" || ev.type === "tool.execution_complete") {
        return `${ev.type}:${ev.data?.toolCallId || ""}`;
    }
    if (ev.type === "assistant.message") {
        const trIds = Array.isArray(ev.data?.toolRequests) ? ev.data.toolRequests.map((t) => t.toolCallId).join(",") : "";
        return `a:${ev.data?.turnId || ""}:${trIds}:${ev.data?.content || ""}`;
    }
    if (ev.type === "user.message") {
        const attCount = Array.isArray(ev.data?.attachments) ? ev.data.attachments.length : 0;
        return `u:${attCount}:${ev.data?.content || ""}`;
    }
    return "";
}

function findBoundaryOverlap(prevFps, nextFps) {
    const maxOverlap = Math.min(prevFps.length, nextFps.length);
    for (let k = maxOverlap; k >= 1; k -= 1) {
        let match = true;
        for (let i = 0; i < k; i += 1) {
            if (prevFps[prevFps.length - k + i] !== nextFps[i]) {
                match = false;
                break;
            }
        }
        if (match) return k;
    }
    return 0;
}

async function runSourceStreamer(session, opts, counters, emit, signal) {
    const coreStreamer = getCoreStreamer(session.source);
    if (coreStreamer) {
        if (session.source === "codex") {
            const paths = Array.isArray(session.rolloutPaths) && session.rolloutPaths.length > 0
                ? session.rolloutPaths
                : [session.filePath];
            if (paths.length === 1) {
                return coreStreamer(paths[0], opts, counters, emit, signal);
            }
            const emittedFps = [];
            for (const segPath of paths) {
                if (signal?.aborted) break;
                const segEvents = [];
                const segFps = [];
                await coreStreamer(segPath, opts, counters, (ev) => {
                    segEvents.push(ev);
                    segFps.push(eventOverlapFingerprint(ev));
                }, signal);
                const overlap = findBoundaryOverlap(emittedFps, segFps);
                for (let i = overlap; i < segEvents.length; i += 1) {
                    emit(segEvents[i]);
                    emittedFps.push(segFps[i]);
                }
            }
            return;
        }
        return coreStreamer(session.filePath, opts, counters, emit, signal);
    }
    const extra = await convertExtraSession(session, { signal });
    if (extra) {
        counters.skippedLines += extra.skippedLines || 0;
        for (const ev of extra.rawEvents) emit(ev);
    }
}

export async function convertSessionToImportEvents(session, options = {}) {
    const opts = {
        includeTools: options.includeTools !== false,
        includeImages: Boolean(options.includeImages),
        // 0 means no truncation; omit/undefined defaults to DEFAULT_MAX_TOOL_OUTPUT.
        maxToolOutputChars: typeof options.maxToolOutputChars === "number" ? options.maxToolOutputChars : DEFAULT_MAX_TOOL_OUTPUT,
    };
    const counters = { skippedLines: 0, omittedImages: 0 };
    const rawEvents = [];
    await runSourceStreamer(session, opts, counters, (ev) => rawEvents.push(ev));
    const events = normalizeImportEvents(rawEvents, opts);
    return {
        events,
        skippedLines: counters.skippedLines,
        omittedImages: counters.omittedImages,
    };
}

/**
 * Stream a session for preview without retaining the entire event array in memory.
 */
export async function previewSession(session, { maxItems = 60, signal } = {}) {
    const opts = { includeTools: true, includeImages: false, maxToolOutputChars: 1000 };
    const counters = { skippedLines: 0, omittedImages: 0 };
    const summary = { totalEvents: 0, userMessages: 0, assistantMessages: 0, toolCalls: 0 };
    const preview = [];

    await runSourceStreamer(session, opts, counters, (ev) => {
        summary.totalEvents += 1;
        if (ev.type === "user.message") summary.userMessages += 1;
        else if (ev.type === "assistant.message") summary.assistantMessages += 1;
        else if (ev.type === "tool.execution_start") summary.toolCalls += 1;

        if (preview.length < maxItems) {
            const item = formatPreviewItem(ev);
            if (item) preview.push(item);
        }
    }, signal);

    return {
        summary,
        skippedLines: counters.skippedLines,
        truncated: summary.totalEvents > maxItems,
        preview,
    };
}

export function summarizeEvents(events) {
    let userMessages = 0;
    let assistantMessages = 0;
    let toolCalls = 0;
    for (const ev of events) {
        if (ev.type === "user.message") userMessages += 1;
        else if (ev.type === "assistant.message") assistantMessages += 1;
        else if (ev.type === "tool.execution_start") toolCalls += 1;
    }
    return { totalEvents: events.length, userMessages, assistantMessages, toolCalls };
}
