import { existsSync, readFileSync, statSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { makeSessionKey } from "./state.mjs";
import {
    classifyCopilotClient,
    EXTRA_PROVIDER_IDS,
    getAllSessionRoots,
    hydrateProviderEntry,
    indexAllProviders,
    parseSimpleYaml,
    readCopilotLightMeta as readCopilotLightMetaProvider,
    stripWindowsExtendedPrefix,
} from "./providers/index.mjs";
export { classifyCopilotClient, parseSimpleYaml, stripWindowsExtendedPrefix };

const CATALOG_TTL_MS = 15_000;
const MAX_HYDRATED_CACHE = 1000;
const MAX_COUNT_META_CACHE = 20_000;
const MAX_WORKSPACE_CACHE = 500;
const MAX_SNAPSHOTS = 3;

let snapshotSeq = 0;
let catalogCache = { snapshotId: 0, at: 0, entries: [], warnings: [] };
let inFlightCatalog = null;
const snapshots = new Map(); // snapshotId -> { entries, warnings }
const hydratedCache = new Map(); // cacheKey -> full session meta (interactive pagination)
const countMetaCache = new Map(); // cacheKey -> lightweight count/workspace meta (background scan)
const workspaceResolveCache = new Map(); // cacheKey -> resolved workspace

let countsState = {
    snapshotId: 0,
    ready: false,
    scanning: false,
    error: null,
    counts: emptyCounts(),
    workspaces: [],
    liveSourceKeys: null,
    codexRolloutsByKey: new Map(),
};

function emptyCounts() {
    const out = {
        codex: 0,
        claude: 0,
        "copilot-cli": 0,
        "copilot-acp": 0,
        "copilot-vscode": 0,
        "copilot-sdk": 0,
        "copilot-app": 0,
    };
    for (const id of EXTRA_PROVIDER_IDS) out[id] = 0;
    return out;
}

function setBounded(map, key, value, maxSize) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    if (map.size > maxSize) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
    }
}

function stripTrailingSlashesKeepRoot(p) {
    if (!p) return "";
    // Keep Windows drive roots like "C:\" and POSIX root "/".
    if (/^[a-zA-Z]:[\\/]+$/.test(p)) return p.slice(0, 2) + (process.platform === "win32" ? "\\" : "/");
    if (/^[\\/]+$/.test(p)) return "/";
    return p.replace(/[\\/]+$/, "");
}

function normalizeWorkspaceKey(cwd) {
    if (!cwd || typeof cwd !== "string") return "";
    const normalized = stripTrailingSlashesKeepRoot(stripWindowsExtendedPrefix(cwd))
        .replace(/\//g, process.platform === "win32" ? "\\" : "/");
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function shortWorkspaceLabel(cwd) {
    if (!cwd) return "(No workspace)";
    const parts = cwd.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
    return parts.length >= 2 ? parts.slice(-2).join("/") : (parts[0] || cwd);
}

function classifyWorkspaceCategory(workspacePath, isGitRepo) {
    const lower = (workspacePath || "").toLowerCase();
    if (
        lower.includes("\\appdata\\local\\temp") ||
        lower.includes("/tmp/") ||
        lower.includes("\\.copilot\\chats") ||
        lower.includes("/.copilot/chats") ||
        lower.includes("\\.gradle\\caches") ||
        lower.includes("\\documents\\codex\\") ||
        lower.includes("\\documents\\copilotdeeplink")
    ) {
        return "temp";
    }
    if (isGitRepo || lower.includes("\\workspace\\") || lower.includes("/workspace/")) {
        return "project";
    }
    return "other";
}

function verifyRepoRemoteMatches(repoDir, repository) {
    if (!repository || !repoDir) return false;
    try {
        const cfgPath = join(repoDir, ".git", "config");
        if (!existsSync(cfgPath)) return false;
        const cfg = readFileSync(cfgPath, "utf8");
        const target = repository.toLowerCase().replace(/\.git$/, "");
        for (const line of cfg.split(/\r?\n/)) {
            const m = line.match(/^\s*url\s*=\s*(.+)$/i);
            if (!m) continue;
            const url = m[1].trim().toLowerCase().replace(/\.git$/, "");
            if (url.endsWith("/" + target) || url.endsWith(":" + target)) return true;
        }
        return false;
    } catch {
        return false;
    }
}

function isNetworkPath(p) {
    return typeof p === "string" && (p.startsWith("\\\\") || p.startsWith("//"));
}

export function resolveCanonicalWorkspace(cwd, repository = "") {
    const cleanCwd = stripTrailingSlashesKeepRoot(stripWindowsExtendedPrefix(cwd || ""));
    const cacheKey = `${normalizeWorkspaceKey(cleanCwd)}|${(repository || "").toLowerCase()}`;
    if (workspaceResolveCache.has(cacheKey)) return workspaceResolveCache.get(cacheKey);

    let workspacePath = cleanCwd;
    let isWorktree = false;
    let isGitRepo = Boolean(repository);

    // Never probe transcript-provided UNC/network paths on disk during automatic discovery (prevents unintended SMB auth).
    if (cleanCwd && !isNetworkPath(cleanCwd) && existsSync(cleanCwd)) {
        let dir = cleanCwd;
        while (true) {
            const dotGit = join(dir, ".git");
            if (existsSync(dotGit)) {
                isGitRepo = true;
                try {
                    const st = statSync(dotGit);
                    if (st.isFile()) {
                        const content = readFileSync(dotGit, "utf8");
                        const m = content.match(/^gitdir:\s*(.+)$/m);
                        if (m) {
                            const absGitDir = resolve(dir, m[1].trim());
                            // Prefer Git's official commondir metadata to locate the main repo's .git directory.
                            const commonDirFile = join(absGitDir, "commondir");
                            let resolvedFromCommon = false;
                            if (existsSync(commonDirFile)) {
                                try {
                                    const relCommon = readFileSync(commonDirFile, "utf8").trim();
                                    const absCommonGit = resolve(absGitDir, relCommon);
                                    if (basename(absCommonGit).toLowerCase() === ".git") {
                                        workspacePath = dirname(absCommonGit);
                                        isWorktree = true;
                                        resolvedFromCommon = true;
                                    }
                                } catch {
                                    // Fall back to path heuristic below.
                                }
                            }
                            if (!resolvedFromCommon) {
                                const wtMatch = absGitDir.match(/^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/i);
                                if (wtMatch && wtMatch[1]) {
                                    workspacePath = wtMatch[1];
                                    isWorktree = true;
                                }
                            }
                        }
                    } else if (st.isDirectory()) {
                        workspacePath = dir;
                    }
                } catch {
                    // Ignore unreadable .git.
                }
                break;
            }
            const parent = dirname(dir);
            if (parent === dir) break;
            dir = parent;
        }
    } else if (cleanCwd) {
        // Deleted worktree fallback: only merge into a local checkout when corroborated by repository remote or repo identity.
        const wtMatch =
            cleanCwd.match(/[\\/]copilot-worktrees[\\/]([^\\/]+)[\\/][^\\/]+/i) ||
            cleanCwd.match(/[\\/]([^\\/]+)\.worktrees[\\/][^\\/]+/i) ||
            cleanCwd.match(/[\\/]\.codex[\\/]worktrees[\\/][^\\/]+[\\/]([^\\/]+)/i) ||
            cleanCwd.match(/[\\/]\.claude[\\/]worktrees[\\/][^\\/]+[\\/]([^\\/]+)/i);
        if (wtMatch && wtMatch[1]) {
            isWorktree = true;
            isGitRepo = true;
            const repoName = wtMatch[1];
            const home = homedir();
            const candidates = [join(home, "workspace", repoName), join(home, "Workspace", repoName)].filter((p) => existsSync(p));
            // Only merge a deleted worktree into a local checkout when repository remote identity is corroborated.
            const verified = repository ? candidates.find((p) => verifyRepoRemoteMatches(p, repository)) : null;
            workspacePath = verified || (repository ? `repo:${repository}` : cleanCwd);
        } else if (repository) {
            const repoName = repository.split("/").pop();
            const home = homedir();
            const candidates = repoName
                ? [join(home, "workspace", repoName), join(home, "Workspace", repoName)].filter((p) => verifyRepoRemoteMatches(p, repository))
                : [];
            workspacePath = candidates[0] || `repo:${repository}`;
        }
    } else if (repository) {
        const repoName = repository.split("/").pop();
        const home = homedir();
        const candidates = repoName
            ? [join(home, "workspace", repoName), join(home, "Workspace", repoName)].filter((p) => verifyRepoRemoteMatches(p, repository))
            : [];
        workspacePath = candidates[0] || `repo:${repository}`;
    }

    const key = normalizeWorkspaceKey(workspacePath);
    const label = workspacePath.startsWith("repo:")
        ? workspacePath.slice(5)
        : (basename(workspacePath) || shortWorkspaceLabel(workspacePath));
    const category = classifyWorkspaceCategory(workspacePath, isGitRepo);
    const result = { workspaceKey: key, workspacePath, workspaceLabel: label, isWorktree, category };
    setBounded(workspaceResolveCache, cacheKey, result, MAX_WORKSPACE_CACHE);
    return result;
}

function getAllowedReadRoots() {
    return getAllSessionRoots().revealRoots;
}

async function validateRealFileUnderRoots(filePath, roots) {
    if (typeof filePath !== "string" || !filePath) return null;
    try {
        const st = await lstat(filePath);
        if (st.isSymbolicLink() || !st.isFile()) return null;
        const realFile = await realpath(filePath);
        const normFile = process.platform === "win32" ? realFile.toLowerCase() : realFile;
        for (const root of roots) {
            let realRoot;
            try {
                realRoot = await realpath(root);
            } catch {
                continue;
            }
            const normRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
            if (normFile.startsWith(normRoot + sep)) return { realFile, st };
        }
    } catch {
        // ignore unreadable/missing
    }
    return null;
}

export async function assertSessionPathsInAllowedRoots(session) {
    const roots = getAllowedReadRoots();
    const candidates = Array.isArray(session?.rolloutPaths) && session.rolloutPaths.length > 0
        ? session.rolloutPaths
        : (session?.filePath ? [session.filePath] : []);
    if (!candidates.length) {
        const err = new Error("Session file path is missing.");
        err.statusCode = 400;
        throw err;
    }
    const validated = [];
    for (const p of candidates) {
        const ok = await validateRealFileUnderRoots(p, roots);
        if (!ok) {
            const err = new Error("Refusing to read session file outside allowed session directories or via symlink.");
            err.statusCode = 400;
            throw err;
        }
        validated.push(ok.realFile);
    }
    return {
        ...session,
        filePath: validated[validated.length - 1],
        ...(validated.length > 1 ? { rolloutPaths: validated } : {}),
    };
}

async function readCopilotLightMeta(item) {
    return readCopilotLightMetaProvider(item, resolveCanonicalWorkspace);
}

const CATEGORY_ORDER = { project: 0, other: 1, temp: 2 };

function buildWorkspaceList(wsMap) {
    return Array.from(wsMap.values()).sort((a, b) =>
        (CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category]) ||
        (b.latestMs - a.latestMs) ||
        (b.count - a.count) ||
        a.label.localeCompare(b.label)
    );
}

async function hydrateNonCopilotRaw(entry) {
    let result = null;
    try {
        result = await hydrateProviderEntry(entry, resolveCanonicalWorkspace);
    } catch {
        result = null;
    }
    if (result && !result.workspaceKey) {
        const ws = resolveCanonicalWorkspace(result.cwd, result.repository);
        result.workspaceKey = ws.workspaceKey;
        result.workspacePath = ws.workspacePath;
        result.workspaceLabel = ws.workspaceLabel;
        result.workspaceCategory = ws.category;
        result.isWorktree = ws.isWorktree;
    }
    return result;
}

async function readNonCopilotCountMeta(entry) {
    const cacheKey = entryCacheKey(entry);
    if (countMetaCache.has(cacheKey)) return countMetaCache.get(cacheKey);
    const full = hydratedCache.has(cacheKey)
        ? hydratedCache.get(cacheKey)
        : await hydrateNonCopilotRaw(entry);
    const light = full
        ? {
            key: full.key,
            source: full.source,
            filePath: full.filePath,
            mtimeMs: entry.mtimeMs,
            workspaceKey: full.workspaceKey,
            workspacePath: full.workspacePath,
            workspaceLabel: full.workspaceLabel,
            workspaceCategory: full.workspaceCategory || "other",
            updatedAtMs: full.updatedAtMs || 0,
        }
        : null;
    setBounded(countMetaCache, cacheKey, light, MAX_COUNT_META_CACHE);
    return light;
}

function startBackgroundCounts(entries, snapshotId, imported = {}) {
    if (countsState.snapshotId === snapshotId && (countsState.ready || countsState.scanning)) return;
    const baseCounts = emptyCounts();
    const nonCopilotEntries = [];
    const copilotEntries = [];
    for (const e of entries) {
        if (e.kind !== "copilot") nonCopilotEntries.push(e);
        else copilotEntries.push(e);
    }
    countsState = { snapshotId, ready: false, scanning: true, error: null, counts: baseCounts, workspaces: [], liveSourceKeys: null, codexRolloutsByKey: new Map() };

    (async () => {
        const BATCH = 64;
        const tally = emptyCounts();
        const wsMap = new Map();
        const codexRollouts = new Map();
        const addWs = (ws, mtimeMs = 0) => {
            if (!ws?.workspaceKey) return;
            const existing = wsMap.get(ws.workspaceKey);
            if (existing) {
                existing.count += 1;
                if (mtimeMs > existing.latestMs) existing.latestMs = mtimeMs;
            } else {
                wsMap.set(ws.workspaceKey, {
                    key: ws.workspaceKey,
                    path: ws.workspacePath,
                    label: ws.workspaceLabel,
                    category: ws.category,
                    count: 1,
                    latestMs: mtimeMs || 0,
                });
            }
        };

        // Scan non-Copilot entries using the dedicated countMetaCache so large histories do not evict hydratedCache.
        const seenKeys = new Set();
        for (let i = 0; i < nonCopilotEntries.length; i += 16) {
            if (countsState.snapshotId !== snapshotId) return;
            const res = await Promise.all(nonCopilotEntries.slice(i, i + 16).map(readNonCopilotCountMeta));
            for (const s of res) {
                if (!s) continue;
                if (s.source === "codex" && s.filePath) {
                    const list = codexRollouts.get(s.key) || [];
                    list.push({ filePath: s.filePath, mtimeMs: s.mtimeMs || 0 });
                    codexRollouts.set(s.key, list);
                }
                if (seenKeys.has(s.key)) continue;
                seenKeys.add(s.key);
                tally[s.source] = (tally[s.source] || 0) + 1;
                if (s.workspaceKey) {
                    addWs({
                        workspaceKey: s.workspaceKey,
                        workspacePath: s.workspacePath,
                        workspaceLabel: s.workspaceLabel,
                        category: s.workspaceCategory || "other",
                    }, s.updatedAtMs || 0);
                }
            }
        }
        const codexRolloutsByKey = new Map();
        for (const [k, list] of codexRollouts.entries()) {
            if (list.length > 1) {
                list.sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.filePath.localeCompare(b.filePath));
                codexRolloutsByKey.set(k, list.map((x) => x.filePath));
            }
        }
        // Only suppress an imported SDK target when its source session still exists on disk.
        const activeImportedTargetIds = new Set();
        for (const [srcKey, rec] of Object.entries(imported || {})) {
            if (rec?.targetSessionId && seenKeys.has(srcKey)) {
                activeImportedTargetIds.add(rec.targetSessionId);
            }
        }
        if (countsState.snapshotId === snapshotId) {
            countsState.counts = { ...tally };
            countsState.workspaces = buildWorkspaceList(wsMap);
            countsState.liveSourceKeys = new Set(seenKeys);
            countsState.codexRolloutsByKey = codexRolloutsByKey;
        }

        // Count Copilot entries using the exact same readCopilotLightMeta + deduplication + imported-target exclusion as pagination.
        for (let i = 0; i < copilotEntries.length; i += BATCH) {
            if (countsState.snapshotId !== snapshotId) return;
            const infos = await Promise.all(copilotEntries.slice(i, i + BATCH).map(async (e) => ({ e, info: await readCopilotLightMeta(e) })));
            for (const { e, info } of infos) {
                const sessionId = info.meta.id || e.id;
                const key = makeSessionKey(info.source, sessionId);
                if (seenKeys.has(key)) continue;
                if (info.source === "copilot-sdk" && activeImportedTargetIds.has(sessionId)) continue;
                seenKeys.add(key);
                tally[info.source] = (tally[info.source] || 0) + 1;
                addWs(info.ws, info.updatedAtMs);
            }
            if (countsState.snapshotId === snapshotId) {
                countsState.counts = { ...tally };
                countsState.workspaces = buildWorkspaceList(wsMap);
            }
        }
        if (countsState.snapshotId === snapshotId) {
            countsState.counts = { ...tally };
            countsState.workspaces = buildWorkspaceList(wsMap);
            countsState.ready = true;
            countsState.scanning = false;
        }
    })().catch((err) => {
        if (countsState.snapshotId === snapshotId) {
            countsState.scanning = false;
            countsState.error = err?.message || String(err);
        }
    });
}

function compareCatalogEntries(a, b) {
    return (b.mtimeMs - a.mtimeMs)
        || a.filePath.localeCompare(b.filePath)
        || (a.id || "").localeCompare(b.id || "")
        || a.kind.localeCompare(b.kind);
}

function entryCacheKey(item) {
    return `${item.kind}:${item.id || ""}:${item.filePath}:${item.mtimeMs}:${item.size}:${item.yamlMtimeMs || 0}`;
}

async function getCatalog(force = false, requestedSnapshotId = 0, imported = {}) {
    if (!force && requestedSnapshotId && snapshots.has(requestedSnapshotId)) {
        return { snapshotId: requestedSnapshotId, ...snapshots.get(requestedSnapshotId) };
    }
    const now = Date.now();
    if (!force && catalogCache.entries.length && now - catalogCache.at < CATALOG_TTL_MS) {
        return catalogCache;
    }
    if (!force && inFlightCatalog) {
        return inFlightCatalog;
    }
    const buildPromise = (async () => {
        const warnings = [];
        const entries = await indexAllProviders(warnings);
        entries.sort(compareCatalogEntries);

        const snapshotId = ++snapshotSeq;
        catalogCache = { snapshotId, at: Date.now(), entries, warnings };
        setBounded(snapshots, snapshotId, { entries, warnings }, MAX_SNAPSHOTS);
        startBackgroundCounts(entries, snapshotId, imported);
        return catalogCache;
    })();
    inFlightCatalog = buildPromise;
    try {
        return await buildPromise;
    } finally {
        if (inFlightCatalog === buildPromise) inFlightCatalog = null;
    }
}

export function invalidateCatalog() {
    catalogCache = { snapshotId: catalogCache.snapshotId, at: 0, entries: [], warnings: [] };
    snapshots.clear();
    countsState.snapshotId = 0;
    countsState.ready = false;
    countsState.scanning = false;
    countsState.codexRolloutsByKey = new Map();
}

export async function getSourceCounts(requestedSnapshotId = 0, force = false, imported = {}) {
    if (!force && requestedSnapshotId > 0) {
        if (countsState.snapshotId === requestedSnapshotId) {
            return {
                snapshotId: countsState.snapshotId,
                counts: { ...countsState.counts },
                workspaces: countsState.workspaces,
                countsReady: countsState.ready,
                countsError: countsState.error,
                superseded: false,
            };
        }
        if (countsState.snapshotId > 0) {
            return {
                snapshotId: countsState.snapshotId,
                counts: { ...countsState.counts },
                workspaces: countsState.workspaces,
                countsReady: countsState.ready,
                countsError: countsState.error,
                superseded: true,
            };
        }
    }
    if (force || !countsState.snapshotId) {
        await getCatalog(force, 0, imported);
    }
    return {
        snapshotId: countsState.snapshotId,
        counts: { ...countsState.counts },
        workspaces: countsState.workspaces,
        countsReady: countsState.ready,
        countsError: countsState.error,
        superseded: Boolean(requestedSnapshotId > 0 && countsState.snapshotId !== requestedSnapshotId),
    };
}

async function hydrateEntry(item) {
    const cacheKey = entryCacheKey(item);
    if (hydratedCache.has(cacheKey)) return hydratedCache.get(cacheKey);

    let result = null;
    try {
        result = await hydrateProviderEntry(item, resolveCanonicalWorkspace);
    } catch {
        result = null;
    }
    if (result && !result.workspaceKey) {
        const ws = resolveCanonicalWorkspace(result.cwd, result.repository);
        result.workspaceKey = ws.workspaceKey;
        result.workspacePath = ws.workspacePath;
        result.workspaceLabel = ws.workspaceLabel;
        result.workspaceCategory = ws.category;
        result.isWorktree = ws.isWorktree;
    }
    setBounded(hydratedCache, cacheKey, result, MAX_HYDRATED_CACHE);
    return result;
}

function matchesSourceFast(entryKind, sourceFilter) {
    if (!sourceFilter || sourceFilter === "all") return true;
    if (sourceFilter.startsWith("copilot-")) return entryKind === "copilot";
    return entryKind === sourceFilter;
}

function matchesSessionFilters(session, { source = "all", cwd = "", q = "", hideCopilotApp = true, hideImported = false, imported = {}, importedTargetIds = null }) {
    if (hideCopilotApp && session.source === "copilot-app") return false;
    // Hide Copilot SDK sessions that were created by migrate-to-copilot itself (already linked on the original row).
    if (importedTargetIds && session.source === "copilot-sdk" && importedTargetIds.has(session.sessionId)) return false;
    if (hideImported && imported[session.key]) return false;
    if (source !== "all" && session.source !== source) return false;
    if (cwd) {
        const sessionWsKey = session.workspaceKey || normalizeWorkspaceKey(session.cwd);
        if (sessionWsKey !== cwd) return false;
    }
    if (!q) return true;
    return (
        (session.title || "").toLowerCase().includes(q) ||
        (session.sessionId || "").toLowerCase().includes(q) ||
        (session.cwd || "").toLowerCase().includes(q) ||
        (session.repository || "").toLowerCase().includes(q) ||
        (session.branch || "").toLowerCase().includes(q) ||
        (session.model || "").toLowerCase().includes(q) ||
        (session.sourceLabel || "").toLowerCase().includes(q)
    );
}

/**
 * Pure pagination over a pre-sorted entry array with an async hydrator.
 * Exported so unit tests can verify exact cursor advancement without touching disk.
 */
export async function paginateEntries(entries, hydrateFn, {
    cursor = 0,
    limit = 40,
    source = "all",
    cwd = "",
    q = "",
    hideCopilotApp = true,
    hideImported = false,
    imported = {},
    liveSourceKeys = null,
    currentSessionId = "",
    batchSize = 16,
} = {}) {
    const normalizedQ = String(q || "").trim().toLowerCase();
    const normalizedCwd = normalizeWorkspaceKey(cwd);
    const pageLimit = Math.min(Math.max(Number(limit) || 40, 1), 200);
    const importedTargetIds = new Set();
    for (const [srcKey, rec] of Object.entries(imported || {})) {
        if (!rec?.targetSessionId) continue;
        if (liveSourceKeys && !liveSourceKeys.has(srcKey)) continue;
        importedTargetIds.add(rec.targetSessionId);
    }
    const seenKeys = new Set();
    let idx = Math.max(Number(cursor) || 0, 0);
    let nextCursor = idx;

    const sessions = [];
    while (idx < entries.length && sessions.length < pageLimit) {
        const batch = [];
        while (idx < entries.length && batch.length < batchSize) {
            const entryIndex = idx;
            const entry = entries[idx];
            idx += 1;
            if (!entry) continue;
            if (matchesSourceFast(entry.kind, source)) {
                batch.push({ entryIndex, entry });
            }
        }
        if (!batch.length) {
            nextCursor = idx;
            break;
        }

        const hydrated = await Promise.all(batch.map((b) => hydrateFn(b.entry)));
        for (let i = 0; i < hydrated.length; i += 1) {
            const s = hydrated[i];
            nextCursor = batch[i].entryIndex + 1;
            if (!s || seenKeys.has(s.key)) continue;
            if (!matchesSessionFilters(s, { source, cwd: normalizedCwd, q: normalizedQ, hideCopilotApp, hideImported, imported, importedTargetIds })) continue;
            seenKeys.add(s.key);
            sessions.push({
                ...s,
                isCurrent: Boolean(currentSessionId && s.sessionId === currentSessionId),
            });
            if (sessions.length >= pageLimit) break;
        }
        if (sessions.length < pageLimit) {
            nextCursor = idx;
        }
    }

    return {
        sessions,
        nextCursor,
        hasMore: nextCursor < entries.length,
    };
}

export async function getSessionPage({
    cursor = 0,
    snapshotId = 0,
    limit = 40,
    source = "all",
    cwd = "",
    q = "",
    hideCopilotApp = true,
    hideImported = false,
    imported = {},
    currentSessionId = "",
    force = false,
} = {}) {
    if (cursor > 0 && !force && snapshotId > 0 && !snapshots.has(snapshotId)) {
        const fresh = await getCatalog(false, 0, imported);
        return {
            snapshotExpired: true,
            sessions: [],
            nextCursor: 0,
            hasMore: false,
            snapshotId: fresh.snapshotId,
            sourceCounts: { ...countsState.counts },
            workspaces: countsState.workspaces,
            countsReady: countsState.ready,
            countsError: countsState.error,
            warnings: fresh.warnings,
        };
    }
    const useSnapshot = cursor > 0 && !force ? snapshotId : 0;
    const catalog = await getCatalog(force, useSnapshot, imported);
    const page = await paginateEntries(catalog.entries, hydrateEntry, {
        cursor,
        limit,
        source,
        cwd,
        q,
        hideCopilotApp,
        hideImported,
        imported,
        liveSourceKeys: countsState.liveSourceKeys || null,
        currentSessionId,
    });

    const enrichedSessions = page.sessions.map((s) => {
        if (s.source === "codex") {
            const rollouts = countsState.codexRolloutsByKey?.get(s.key);
            if (Array.isArray(rollouts) && rollouts.length > 1) {
                return { ...s, rolloutPaths: rollouts };
            }
        }
        return s;
    });

    return {
        ...page,
        sessions: enrichedSessions,
        snapshotId: catalog.snapshotId,
        sourceCounts: { ...countsState.counts },
        workspaces: countsState.workspaces,
        countsReady: countsState.ready,
        countsError: countsState.error,
        warnings: catalog.warnings,
    };
}

export function removeDeletedFromCatalog({ key, source, deletedPaths = [], partial = false }) {
    const normSet = new Set(
        deletedPaths.map((p) => (process.platform === "win32" ? p.toLowerCase() : p))
    );
    const matchesDeleted = (entry) => {
        if (!entry) return false;
        const ep = process.platform === "win32" ? entry.filePath.toLowerCase() : entry.filePath;
        if (normSet.has(ep)) return true;
        if (entry.dirPath) {
            const dp = process.platform === "win32" ? entry.dirPath.toLowerCase() : entry.dirPath;
            if (normSet.has(dp)) return true;
        }
        return false;
    };
    if (catalogCache.entries.length) {
        catalogCache.entries = catalogCache.entries.filter((e) => !matchesDeleted(e));
    }
    // Preserve snapshot array index positions using null tombstones so active pagination cursors never shift.
    for (const snap of snapshots.values()) {
        if (Array.isArray(snap.entries)) {
            snap.entries = snap.entries.map((e) => (matchesDeleted(e) ? null : e));
        }
    }
    for (const [ck, val] of hydratedCache.entries()) {
        if (val && ((!partial && val.key === key) || normSet.has(process.platform === "win32" ? (val.filePath || "").toLowerCase() : (val.filePath || "")))) {
            hydratedCache.delete(ck);
        }
    }
    for (const [ck, val] of countMetaCache.entries()) {
        if (val && ((!partial && val.key === key) || normSet.has(process.platform === "win32" ? (val.filePath || "").toLowerCase() : (val.filePath || "")))) {
            countMetaCache.delete(ck);
        }
    }
    if (countsState.codexRolloutsByKey && key) {
        if (partial) {
            const remaining = (countsState.codexRolloutsByKey.get(key) || []).filter(
                (p) => !normSet.has(process.platform === "win32" ? p.toLowerCase() : p)
            );
            if (remaining.length > 1) countsState.codexRolloutsByKey.set(key, remaining);
            else countsState.codexRolloutsByKey.delete(key);
        } else {
            countsState.codexRolloutsByKey.delete(key);
        }
    }
    if (!partial && countsState.liveSourceKeys && key) {
        countsState.liveSourceKeys.delete(key);
    }
    if (!partial && source && countsState.counts && countsState.counts[source] > 0) {
        countsState.counts = { ...countsState.counts, [source]: countsState.counts[source] - 1 };
    }
}

export async function findRolloutPathsForSession(session, imported = {}) {
    if (!session || session.source !== "codex") {
        return session?.filePath ? [session.filePath] : [];
    }
    const cached = countsState.codexRolloutsByKey?.get(session.key);
    if (Array.isArray(cached) && cached.length > 0) {
        return [...cached];
    }
    const catalog = await getCatalog(false, 0, imported);
    const matched = [];
    const seen = new Set();
    for (const entry of catalog.entries) {
        if (entry.kind !== "codex") continue;
        const s = await readNonCopilotCountMeta(entry);
        if (s && s.key === session.key && s.filePath && !seen.has(s.filePath)) {
            seen.add(s.filePath);
            matched.push({ filePath: s.filePath, mtimeMs: entry.mtimeMs || 0 });
        }
    }
    if (session.filePath && !seen.has(session.filePath)) {
        matched.push({ filePath: session.filePath, mtimeMs: session.updatedAtMs || 0 });
    }
    matched.sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.filePath.localeCompare(b.filePath));
    return matched.map((m) => m.filePath);
}

export async function findSessionInEntries(entries, hydrateFn, key, { currentSessionId = "", filePath = "" } = {}) {
    const colon = key.indexOf(":");
    const source = colon > 0 ? key.slice(0, colon) : "all";
    const expectedId = colon > 0 ? key.slice(colon + 1) : "";

    // If caller supplied a filePath (from the displayed row), narrow to entries at that path.
    // Multiple sessions can share a single SQLite DB filePath (Cursor, Kiro, OpenCode), so match by id first then hydrate candidates.
    if (filePath) {
        const normTarget = process.platform === "win32" ? filePath.toLowerCase() : filePath;
        const pathMatches = entries.filter((e) =>
            matchesSourceFast(e.kind, source) &&
            (process.platform === "win32" ? e.filePath.toLowerCase() : e.filePath) === normTarget
        );
        if (!pathMatches.length) return null;
        const prioritized = expectedId
            ? [
                ...pathMatches.filter((e) => e.id === expectedId),
                ...pathMatches.filter((e) => e.id !== expectedId),
            ]
            : pathMatches;
        for (const candidate of prioritized) {
            const s = await hydrateFn(candidate);
            if (s && s.key === key) {
                return { ...s, isCurrent: Boolean(currentSessionId && s.sessionId === currentSessionId) };
            }
        }
        return null;
    }

    // Otherwise resolve in strict catalog order (identical to pagination order) so the authoritative representative always matches the list.
    for (const entry of entries) {
        if (!matchesSourceFast(entry.kind, source)) continue;
        if (expectedId && entry.id && entry.id !== expectedId) continue;
        const s = await hydrateFn(entry);
        if (s && s.key === key) {
            return { ...s, isCurrent: Boolean(currentSessionId && s.sessionId === currentSessionId) };
        }
    }
    return null;
}

export async function findSessionByKey(key, { currentSessionId = "", filePath = "", imported = {} } = {}) {
    const catalog = await getCatalog(false, 0, imported);
    const found = await findSessionInEntries(catalog.entries, hydrateEntry, key, { currentSessionId, filePath });
    if (!found) return null;
    if (found.source === "codex") {
        const rolloutPaths = await findRolloutPathsForSession(found, imported);
        if (rolloutPaths.length > 1) found.rolloutPaths = rolloutPaths;
    }
    return found;
}

export async function listSessionsForAction({ source = "all", limit = 50, currentSessionId = "", imported = {} } = {}) {
    const pageLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const catalog = await getCatalog(false);
    const page = await paginateEntries(catalog.entries, hydrateEntry, {
        cursor: 0,
        limit: pageLimit,
        source,
        hideCopilotApp: false,
        imported,
        currentSessionId,
    });
    return {
        sessions: page.sessions,
        hasMore: page.hasMore,
        sourceCounts: { ...countsState.counts },
        countsReady: countsState.ready,
    };
}
