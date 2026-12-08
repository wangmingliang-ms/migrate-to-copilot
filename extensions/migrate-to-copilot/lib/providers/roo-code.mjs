import { convertAnthropicMessagesJson, getClineFamilyRoots, hydrateClineFamily, indexClineFamily } from "./cline-family.mjs";

export const id = "roo-code";
export const label = "Roo Code";
const EXTENSION_ID = "rooveterinaryinc.roo-cline";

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
