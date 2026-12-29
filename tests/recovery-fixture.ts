import { handleLine } from "../src/bridge.js";

export const options = { permissionMode: "full", permissionScope: "full", approvalReviewer: null, permissionEscalation: null };
export const send = (message: Record<string, unknown>) => handleLine(JSON.stringify({ jsonrpc: "2.0", ...message }));
export const flush = () => new Promise<void>(resolve => setTimeout(resolve, 30));
