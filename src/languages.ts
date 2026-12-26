import { iso6392 } from "iso-639-2";

const aliases = new Map<string, string>();
export const languageOptions = iso6392.flatMap(({ name, iso6391, iso6392B, iso6392T }) => {
  const code = iso6392T ?? iso6392B;
  if (code.length !== 3 || ["und", "mul", "mis", "zxx"].includes(code)) return [];
  const names = name.split("; ");
  for (const alias of [code, iso6391, iso6392B, ...names]) {
    if (alias) aliases.set(alias.toLowerCase(), code);
  }
  return [{ code, name: names[0] }];
}).sort((a, b) => a.name.localeCompare(b.name, "en"));

export function languageCode(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const tag = value.trim().toLowerCase();
  return aliases.get(tag) ?? (/^[a-z]{2,3}[-_](?:[a-z]{2}|[0-9]{3})$/.test(tag)
    ? aliases.get(tag.split(/[-_]/)[0]) : undefined);
}
