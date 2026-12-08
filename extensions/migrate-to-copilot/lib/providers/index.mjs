import * as codex from "./codex.mjs";
import * as claude from "./claude.mjs";
import * as copilot from "./copilot.mjs";
import * as cursor from "./cursor.mjs";
import * as gemini from "./gemini.mjs";
import * as antigravity from "./antigravity.mjs";
import * as kiro from "./kiro.mjs";
import * as codebuddy from "./codebuddy.mjs";
import * as opencode from "./opencode.mjs";
import * as cline from "./cline.mjs";
import * as rooCode from "./roo-code.mjs";
import { convertAnthropicMessagesJson, hydrateClineFamily, indexClineFamily } from "./cline-family.mjs";
export { uriToLocalPath, stripWindowsExtendedPrefix } from "./shared.mjs";
export { classifyCopilotClient, parseSimpleYaml } from "./copilot.mjs";

export const CORE_PROVIDERS = [codex, claude, copilot];

export const EXTRA_PROVIDERS = [
    cursor,
    gemini,
    antigravity,
    kiro,
    codebuddy,
    opencode,
    cline,
    rooCode,
];

export const ALL_PROVIDERS = [...CORE_PROVIDERS, ...EXTRA_PROVIDERS];
export const EXTRA_PROVIDER_IDS = EXTRA_PROVIDERS.map((p) => p.id);

const providerById = new Map(ALL_PROVIDERS.map((p) => [p.id, p]));

export function getAllSessionRoots() {
    const deleteRoots = [];
    const revealRoots = [];
    for (const provider of ALL_PROVIDERS) {
        const roots = provider.getRoots();
        deleteRoots.push(...roots.deleteRoots);
        revealRoots.push(...roots.revealRoots);
    }
    return {
        deleteRoots: [...new Set(deleteRoots)],
        revealRoots: [...new Set([...deleteRoots, ...revealRoots])],
    };
}

export function getExtraSessionRoots() {
    const deleteRoots = [];
    const revealRoots = [];
    for (const provider of EXTRA_PROVIDERS) {
        const roots = provider.getRoots();
        deleteRoots.push(...roots.deleteRoots);
        revealRoots.push(...roots.revealRoots);
    }
    return {
        deleteRoots: [...new Set(deleteRoots)],
        revealRoots: [...new Set([...deleteRoots, ...revealRoots])],
    };
}

export async function indexAllProviders(warnings = []) {
    const results = await Promise.all([
        codex.index(warnings),
        claude.index(warnings),
        copilot.index(warnings),
        ...EXTRA_PROVIDERS.map((p) => p.index()),
    ]);
    return results.flat();
}

export async function hydrateProviderEntry(item, resolveCanonicalWorkspace) {
    if (item.kind === "copilot") return copilot.hydrate(item, resolveCanonicalWorkspace);
    const provider = providerById.get(item.kind);
    return provider ? provider.hydrate(item) : null;
}

export async function readCopilotLightMeta(item, resolveCanonicalWorkspace) {
    return copilot.readLightMeta(item, resolveCanonicalWorkspace);
}

export function getCoreStreamer(source) {
    if (source === "codex") return codex.streamRecords;
    if (source === "claude") return claude.streamRecords;
    if (typeof source === "string" && source.startsWith("copilot-")) return copilot.streamRecords;
    return null;
}

export async function convertExtraSession(session, opts = {}) {
    const provider = providerById.get(session.source);
    return provider?.convert ? provider.convert(session, opts) : null;
}

// Export individual adapters for direct unit testing with synthetic fixtures.
export const extraProviderAdapters = {
    indexGemini: gemini.index,
    hydrateGemini: gemini.hydrate,
    convertGemini: gemini.convert,
    indexAntigravity: antigravity.index,
    hydrateAntigravity: antigravity.hydrate,
    convertAntigravity: antigravity.convert,
    indexCodeBuddy: codebuddy.index,
    hydrateCodeBuddy: codebuddy.hydrate,
    convertCodeBuddy: codebuddy.convert,
    indexOpenCode: opencode.index,
    hydrateOpenCode: opencode.hydrate,
    convertOpenCode: opencode.convert,
    indexClineFamily,
    hydrateClineFamily,
    convertAnthropicMessagesJson,
    indexCursor: cursor.index,
    hydrateCursor: cursor.hydrate,
    convertCursor: cursor.convert,
    indexKiro: kiro.index,
    hydrateKiro: kiro.hydrate,
    convertKiro: kiro.convert,
};
