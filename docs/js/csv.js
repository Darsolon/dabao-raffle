// Names out of a CSV file, such as a form export.

const NAME_COLUMNS = ["display name", "displayname", "name", "nickname", "alias", "full name"];

/** A file's text. Excel may save CSV in the old Windows encoding. */
export function decodeText(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes); // also drops the byte-order mark
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/** Rows of cells. The separator (comma, semicolon or tab) is the one most used in the first line. */
export function parseCsv(text) {
  const firstLine = text.split("\n", 1)[0];
  const count = (c) => firstLine.split(c).length;
  const separator = [",", ";", "\t"].reduce((best, c) => (count(c) > count(best) ? c : best));
  const rows = [[""]];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const row = rows.at(-1);
    if (quoted) {
      if (c !== '"') row[row.length - 1] += c;
      else if (text[i + 1] === '"') row[row.length - 1] += text[++i];
      else quoted = false;
    } else if (c === '"' && row.at(-1) === "") quoted = true;
    else if (c === separator) row.push("");
    else if (c === "\n") rows.push([""]);
    else if (c !== "\r") row[row.length - 1] += c;
  }
  return rows.filter((row) => row.some((cell) => cell.trim()));
}

/** Index of the column that holds names, or -1 if the heading doesn't say. */
export function nameColumn(headings) {
  const lower = headings.map((h) => h.trim().toLowerCase());
  return NAME_COLUMNS.map((name) => lower.indexOf(name)).find((i) => i >= 0) ?? -1;
}

/** One name per entry, on one line, empty ones dropped. */
export const cleanNames = (names) => names.map((n) => (n ?? "").trim().replace(/\s+/g, " ")).filter(Boolean);
