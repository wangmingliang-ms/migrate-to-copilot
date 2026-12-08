import { createReadStream } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join, sep } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

export const HEAD_BYTES = 256 * 1024;
export const TAIL_BYTES = 32 * 1024;
const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;
const SQLITE_BUSY_TIMEOUT_MS = 2000;

let sqlitePromise = null;
async function getDatabaseSync() {
    if (!sqlitePromise) {
        sqlitePromise = import("node:sqlite").then((m) => m.DatabaseSync).catch(() => null);
    }
    return sqlitePromise;
}

export async function openReadOnlySqlite(dbPath, timeout = SQLITE_BUSY_TIMEOUT_MS) {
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

export function cleanText(raw, fallback = "Untitled session") {
    if (typeof raw !== "string") return fallback;
    const cleaned = raw
        .replace(/<system_reminder>[\s\S]*?<\/system_reminder>/gi, " ")
        .replace(/<current_datetime>[\s\S]*?<\/current_datetime>/gi, " ")
        .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, " ")
        .replace(/<feishu-context[^>]*\/?>/gi, " ")
        .replace(/<humming-hint>[\s\S]*?<\/humming-hint>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (!cleaned) return fallback;
    return cleaned.length > 140 ? `${cleaned.slice(0, 137)}...` : cleaned;
}

export function stringifyOutput(output) {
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

export function safeJsonParse(raw) {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== "string") return raw;
    try {
        return JSON.parse(raw);
    } catch {
        return { raw };
    }
}

export function getAppConfigBase(appName) {
    if (process.platform === "win32") {
        return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), appName, "User");
    }
    if (process.platform === "darwin") {
        return join(homedir(), "Library", "Application Support", appName, "User");
    }
    return join(homedir(), ".config", appName, "User");
}

export async function streamJsonl(filePath, onRecord, signal) {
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

export async function validateRealFileUnderRoot(filePath, root) {
    if (typeof filePath !== "string" || !filePath) return null;
    try {
        const st = await lstat(filePath);
        if (st.isSymbolicLink() || !st.isFile()) return null;
        const realFile = await realpath(filePath);
        const realRoot = await realpath(root);
        const normFile = process.platform === "win32" ? realFile.toLowerCase() : realFile;
        const normRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
        if (normFile.startsWith(normRoot + sep)) return { realFile, st };
    } catch {
        // ignore unreadable/missing
    }
    return null;
}

export function stripWindowsExtendedPrefix(p) {
    if (typeof p !== "string") return "";
    if (p.startsWith("\\\\?\\UNC\\")) return `\\\\${p.slice(8)}`;
    if (p.startsWith("\\\\?\\")) return p.slice(4);
    return p;
}

export async function collectFilesRecursive(dir, predicate, results = [], warnings = []) {
    let entries;
    try {
        entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
        if (err?.code && err.code !== "ENOENT") {
            warnings.push(`Could not read ${dir}: ${err.code}`);
        }
        return results;
    }
    for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
            await collectFilesRecursive(full, predicate, results, warnings);
        } else if (entry.isFile() && predicate(entry.name, full)) {
            results.push(full);
        }
    }
    return results;
}

export async function readHeadAndTail(filePath, size) {
    const handle = await open(filePath, "r");
    try {
        const headLen = Math.min(size, HEAD_BYTES);
        const headBuf = Buffer.allocUnsafe(headLen);
        const { bytesRead: headRead } = await handle.read(headBuf, 0, headLen, 0);
        const headText = headBuf.subarray(0, headRead).toString("utf8");

        let tailText = "";
        if (size > HEAD_BYTES) {
            const tailLen = Math.min(TAIL_BYTES, size - HEAD_BYTES);
            const tailBuf = Buffer.allocUnsafe(tailLen);
            const { bytesRead: tailRead } = await handle.read(tailBuf, 0, tailLen, size - tailLen);
            tailText = tailBuf.subarray(0, tailRead).toString("utf8");
        }
        return { headText, tailText };
    } finally {
        await handle.close();
    }
}

export async function readHeadOnly(filePath, size, maxBytes = 64 * 1024) {
    const handle = await open(filePath, "r");
    try {
        const len = Math.min(size, maxBytes);
        const buf = Buffer.allocUnsafe(len);
        const { bytesRead } = await handle.read(buf, 0, len, 0);
        return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
        await handle.close();
    }
}

export function parseJsonLines(text, skipFirstPartial = false) {
    const lines = text.split(/\r?\n/);
    const start = skipFirstPartial ? 1 : 0;
    const out = [];
    for (let i = start; i < lines.length; i += 1) {
        const line = lines[i].trim();
        if (!line || !line.startsWith("{")) continue;
        try {
            out.push(JSON.parse(line));
        } catch {
            // Partial or malformed line
        }
    }
    return out;
}

export function extractTextFromBlocks(content) {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    const parts = [];
    for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if ((block.type === "text" || block.type === "input_text" || block.type === "output_text") && typeof block.text === "string") {
            parts.push(block.text);
        }
    }
    return parts.join("\n").trim();
}

export function buildImageBlob(mimeType, data, displayName, counters) {
    if (typeof data !== "string" || !data) {
        counters.omittedImages += 1;
        return null;
    }
    const approxBytes = Math.floor((data.length * 3) / 4);
    if (approxBytes > MAX_INLINE_IMAGE_BYTES) {
        counters.omittedImages += 1;
        return null;
    }
    const safeMime = mimeType || "image/png";
    const ext = safeMime.split("/")[1] || "bin";
    return {
        type: "blob",
        mimeType: safeMime,
        displayName: displayName || `image.${ext}`,
        data,
    };
}

export async function streamJsonlStrict(filePath, onRecord, counters, signal) {
    const stream = createReadStream(filePath, { encoding: "utf8" });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    const onAbort = () => { rl.close(); stream.destroy(); };
    if (signal) {
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
        for await (const line of rl) {
            if (signal?.aborted) break;
            const trimmed = line.trim();
            if (!trimmed) continue;
            let obj;
            try {
                obj = JSON.parse(trimmed);
            } catch {
                counters.skippedLines += 1;
                continue;
            }
            if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
                counters.skippedLines += 1;
                continue;
            }
            onRecord(obj);
        }
    } finally {
        if (signal) signal.removeEventListener("abort", onAbort);
        stream.destroy();
    }
}
