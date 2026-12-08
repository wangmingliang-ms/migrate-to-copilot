import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { dirname, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { rm } from "node:fs/promises";
import { renderUiHtml } from "./ui.mjs";

const ALLOWED_SESSION_ROOTS = [
    resolve(homedir(), ".codex", "sessions"),
    resolve(homedir(), ".claude", "projects"),
    resolve(homedir(), ".copilot", "session-state"),
];

function isUnderAllowedRoot(targetPath) {
    const abs = resolve(targetPath);
    const norm = process.platform === "win32" ? abs.toLowerCase() : abs;
    return ALLOWED_SESSION_ROOTS.some((root) => {
        const r = process.platform === "win32" ? root.toLowerCase() : root;
        return norm.startsWith(r + sep);
    });
}

export function revealInFileExplorer(filePath) {
    if (typeof filePath !== "string" || !filePath || !isUnderAllowedRoot(filePath)) {
        const err = new Error("Path is outside allowed session directories.");
        err.statusCode = 400;
        throw err;
    }
    const abs = resolve(filePath);
    if (process.platform === "win32") {
        const child = spawn("explorer.exe", [`/select,${abs}`], { detached: true, stdio: "ignore" });
        child.unref();
    } else if (process.platform === "darwin") {
        const child = spawn("open", ["-R", abs], { detached: true, stdio: "ignore" });
        child.unref();
    } else {
        const child = spawn("xdg-open", [dirname(abs)], { detached: true, stdio: "ignore" });
        child.unref();
    }
}

export async function deleteSessionFiles(sessionMeta) {
    const filePath = sessionMeta?.filePath;
    if (typeof filePath !== "string" || !filePath || !isUnderAllowedRoot(filePath)) {
        const err = new Error("Refusing to delete path outside allowed session directories.");
        err.statusCode = 400;
        throw err;
    }
    const isCopilotDir = typeof sessionMeta.source === "string" && sessionMeta.source.startsWith("copilot-");
    const target = isCopilotDir ? dirname(resolve(filePath)) : resolve(filePath);
    if (!isUnderAllowedRoot(target)) {
        const err = new Error("Refusing to delete root session directory.");
        err.statusCode = 400;
        throw err;
    }
    await rm(target, { recursive: isCopilotDir, force: true });
    return { deletedPath: target };
}

const DEEP_LINK_RE = /^(ghapp|github-app):\/\/sessions\/[0-9a-zA-Z_-]{1,128}$/;

function safeTokenEquals(a, b) {
    if (typeof a !== "string" || typeof b !== "string") return false;
    const ba = Buffer.from(a, "utf8");
    const bb = Buffer.from(b, "utf8");
    if (ba.length !== bb.length) return false;
    return timingSafeEqual(ba, bb);
}

export function openDeepLink(url) {
    if (typeof url !== "string" || !DEEP_LINK_RE.test(url)) {
        const err = new Error("Invalid Copilot App session deep link.");
        err.statusCode = 400;
        return Promise.reject(err);
    }

    let cmd;
    let args;
    if (process.platform === "win32") {
        // PowerShell Start-Process avoids cmd.exe metacharacter parsing while still using ShellExecute.
        cmd = "powershell.exe";
        args = ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", "Start-Process", "-FilePath", url];
    } else if (process.platform === "darwin") {
        cmd = "open";
        args = [url];
    } else {
        cmd = "xdg-open";
        args = [url];
    }

    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (err) reject(err);
            else resolve();
        };

        let child;
        try {
            child = spawn(cmd, args, { stdio: "ignore", windowsHide: true });
        } catch (err) {
            finish(new Error(`Failed to launch ${cmd}: ${err?.message || String(err)}`));
            return;
        }

        // Detached GUI openers may stay alive briefly; resolve once launched without immediate error.
        const timer = setTimeout(() => {
            child.unref?.();
            finish(null);
        }, 1500);

        child.on("error", (err) => {
            finish(new Error(`Failed to launch ${cmd}: ${err?.message || String(err)}`));
        });
        child.on("exit", (code) => {
            if (code === 0 || code === null) finish(null);
            else finish(new Error(`${cmd} exited with code ${code} while opening deep link.`));
        });
    });
}

function sendJson(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
    });
    res.end(body);
}

async function readJsonBody(req) {
    const ct = String(req.headers["content-type"] || "").toLowerCase();
    if (!ct.startsWith("application/json")) {
        const err = new Error("Content-Type must be application/json");
        err.statusCode = 415;
        throw err;
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        total += chunk.length;
        if (total > 1024 * 1024) {
            const err = new Error("Request body too large");
            err.statusCode = 413;
            throw err;
        }
        chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    try {
        return text ? JSON.parse(text) : {};
    } catch {
        const err = new Error("Invalid JSON request body");
        err.statusCode = 400;
        throw err;
    }
}

export async function startCanvasServer({ getSessions, getCounts, getPreview, importByKey, deleteByKey }) {
    const token = randomBytes(32).toString("hex");
    const html = renderUiHtml(token);
    let expectedHost = "";
    let expectedOrigin = "";

    const server = createServer(async (req, res) => {
        try {
            const host = String(req.headers.host || "");
            if (expectedHost && host !== expectedHost) {
                sendJson(res, 403, { error: "Forbidden host" });
                return;
            }
            const origin = req.headers.origin;
            if (origin && expectedOrigin && origin !== expectedOrigin) {
                sendJson(res, 403, { error: "Forbidden origin" });
                return;
            }

            const url = new URL(req.url || "/", `http://${expectedHost || "127.0.0.1"}`);
            if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
                const reqToken = url.searchParams.get("token") || "";
                if (!safeTokenEquals(reqToken, token)) {
                    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
                    res.end("Forbidden: missing or invalid canvas token.");
                    return;
                }
                res.writeHead(200, {
                    "Content-Type": "text/html; charset=utf-8",
                    "Cache-Control": "no-store",
                    "X-Content-Type-Options": "nosniff",
                });
                res.end(html);
                return;
            }

            // All API routes require the per-instance capability token header.
            const apiToken = String(req.headers["x-session-importer-token"] || "");
            if (!safeTokenEquals(apiToken, token)) {
                sendJson(res, 401, { error: "Unauthorized" });
                return;
            }

            if (req.method === "GET" && url.pathname === "/api/counts") {
                const payload = await getCounts();
                sendJson(res, 200, payload);
                return;
            }
            if (req.method === "GET" && url.pathname === "/api/sessions") {
                const payload = await getSessions({
                    cursor: Number(url.searchParams.get("cursor")) || 0,
                    snapshotId: Number(url.searchParams.get("snapshotId")) || 0,
                    limit: Number(url.searchParams.get("limit")) || 40,
                    source: url.searchParams.get("source") || "all",
                    cwd: url.searchParams.get("cwd") || "",
                    q: url.searchParams.get("q") || "",
                    hideCopilotApp: url.searchParams.get("hideCopilotApp") !== "0",
                    hideImported: url.searchParams.get("hideImported") === "1",
                    force: url.searchParams.get("refresh") === "1",
                });
                sendJson(res, 200, payload);
                return;
            }
            if (req.method === "GET" && url.pathname === "/api/preview") {
                const key = url.searchParams.get("key") || "";
                const payload = await getPreview(key);
                sendJson(res, 200, payload);
                return;
            }
            if (req.method === "POST" && url.pathname === "/api/import") {
                const body = await readJsonBody(req);
                const payload = await importByKey(body.key, body.options || {});
                sendJson(res, 200, payload);
                return;
            }
            if (req.method === "POST" && url.pathname === "/api/open-deeplink") {
                const body = await readJsonBody(req);
                await openDeepLink(body.url);
                sendJson(res, 200, { ok: true, url: body.url });
                return;
            }
            if (req.method === "POST" && url.pathname === "/api/reveal-file") {
                const body = await readJsonBody(req);
                revealInFileExplorer(body.filePath);
                sendJson(res, 200, { ok: true });
                return;
            }
            if (req.method === "POST" && url.pathname === "/api/delete-session") {
                const body = await readJsonBody(req);
                const payload = await deleteByKey(body.key);
                sendJson(res, 200, payload);
                return;
            }
            sendJson(res, 404, { error: "Not found" });
        } catch (err) {
            sendJson(res, err?.statusCode || 500, { error: err?.message || String(err) });
        }
    });

    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
        });
    });

    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    expectedHost = `127.0.0.1:${port}`;
    expectedOrigin = `http://${expectedHost}`;
    return { server, token, url: `http://${expectedHost}/?token=${token}` };
}
