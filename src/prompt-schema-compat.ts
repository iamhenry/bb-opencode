// SDK 0.4.16 predates BB's $ skill mentions. Validate every other field with
// the SDK unchanged, and restore the trigger after validation. Never change
// the request itself or treat a skill as a slash command.
function rewriteSkillTriggers(value: unknown, original?: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.input)) return value;
  const originalInput = original && typeof original === "object"
    ? (original as Record<string, unknown>).input : undefined;
  return {
    ...record,
    input: record.input.map((item: unknown, i: number) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      const part = item as Record<string, unknown>;
      if (part.type !== "text" || !Array.isArray(part.mentions)) return item;
      const originalPart = Array.isArray(originalInput) ? originalInput[i] : undefined;
      const originalMentions = originalPart && typeof originalPart === "object"
        ? (originalPart as Record<string, unknown>).mentions : undefined;
      return { ...part, mentions: part.mentions.map((mention: unknown, j: number) => {
        if (!mention || typeof mention !== "object" || Array.isArray(mention)) return mention;
        const entry = mention as Record<string, unknown>;
        const resource = entry.resource;
        if (!resource || typeof resource !== "object" || Array.isArray(resource)) return mention;
        const ref = resource as Record<string, unknown>;
        const originalMention = Array.isArray(originalMentions) ? originalMentions[j] : undefined;
        const originalResource = originalMention && typeof originalMention === "object"
          ? (originalMention as Record<string, unknown>).resource : undefined;
        const source = original === undefined ? ref : originalResource as Record<string, unknown> | undefined;
        if (!source || source.kind !== "command" || source.source !== "skill" || source.trigger !== "$") return mention;
        return { ...entry, resource: { ...ref, trigger: original === undefined ? "/" : "$" } };
      }) };
    }),
  };
}

export function parsePromptParams<T extends { success: boolean }>(
  schema: { safeParse(value: unknown): T },
  params: unknown,
): T {
  const parsed = schema.safeParse(rewriteSkillTriggers(params));
  if (!parsed.success) return parsed;
  const result = parsed as T & { data: unknown };
  return { ...result, data: rewriteSkillTriggers(result.data, params) };
}
