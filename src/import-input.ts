export const IMPORT_INPUT = "[bb: restore OpenCode session history]";
export const IMPORT_COMPLETION = "opencode/import-completion";

export function isImportInput(input: readonly { type: string; text?: string }[]) {
  return input.length === 1 && input[0]?.type === "text" && input[0].text === IMPORT_INPUT;
}
