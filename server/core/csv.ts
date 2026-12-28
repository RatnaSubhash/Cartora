type Cell = string | number | boolean | Date | null | undefined;

/** Spreadsheets run cells that start with these characters as formulas, so a customer's name could become one. */
const safe = (text: string) => (/^[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text) ? `'${text}` : text);

export function toCsv(columns: string[], rows: Record<string, Cell>[]): string {
  const cell = (value: Cell) => {
    const text = safe(value instanceof Date ? value.toISOString() : String(value ?? ""));
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return `\uFEFF${[columns, ...rows.map((r) => columns.map((c) => r[c]))].map((line) => line.map(cell).join(",")).join("\r\n")}\r\n`;
}

/** Returns one object for each line, by the names in the first line. */
export function fromCsv(text: string): Record<string, string>[] {
  const lines: string[][] = [[]];
  let cell = "";
  let quoted = false;
  const input = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (input[i + 1] === '"') (cell += '"'), i++;
      else quoted = false;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === "," || c === "\n") {
      lines.at(-1)!.push(cell.replace(/\r$/, ""));
      cell = "";
      if (c === "\n") lines.push([]);
    } else cell += c;
  }
  lines.at(-1)!.push(cell.replace(/\r$/, ""));
  const [head = [], ...rest] = lines;
  return rest.filter((l) => l.some((v) => v.trim())).map((l) => Object.fromEntries(head.map((name, i) => [name.trim(), (l[i] ?? "").trim().replace(/^'(?=[=+\-@])/, "")])));
}
