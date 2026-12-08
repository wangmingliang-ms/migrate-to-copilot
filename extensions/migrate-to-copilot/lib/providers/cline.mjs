import { convertAnthropicMessagesJson, getClineFamilyRoots, hydrateClineFamily, indexClineFamily } from "./cline-family.mjs";

export const id = "cline";
export const label = "Cline";
const EXTENSION_ID = "saoudrizwan.claude-dev";

export function getRoots() {
    return getClineFamilyRoots(EXTENSION_ID);
}

export async function index(tasksRoot) {
    return indexClineFamily(id, EXTENSION_ID, tasksRoot);
}

export async function hydrate(item) {
    return hydrateClineFamily(item, id, label);
}

export async function convert(session) {
    return convertAnthropicMessagesJson(session);
}
