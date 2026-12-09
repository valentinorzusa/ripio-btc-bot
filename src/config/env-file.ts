import { readFileSync, writeFileSync } from "node:fs";

export function setEnvVarInContent(content: string, key: string, value: string): string {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const prefix = `${key}=`;
  let replaced = false;

  const updated = lines.map((line) => {
    if (line.startsWith(prefix)) {
      replaced = true;
      return `${prefix}${value}`;
    }
    return line;
  });

  if (!replaced) {
    if (updated.length > 0 && updated[updated.length - 1] === "") {
      updated[updated.length - 1] = `${prefix}${value}`;
      updated.push("");
    } else {
      updated.push(`${prefix}${value}`);
    }
  }

  return updated.join(eol);
}

export function updateEnvFile(envPath: string, key: string, value: string): void {
  const raw = readFileSync(envPath, "utf8");
  const next = setEnvVarInContent(raw, key, value);
  writeFileSync(envPath, next, "utf8");
}
