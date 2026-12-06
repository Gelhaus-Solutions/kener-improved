/**
 * CSV for a subscriber export.
 *
 * Cells are untrusted: an address or a name an attacker chose can start with
 * `=`, `+`, `-` or `@`, and a spreadsheet opened by an administrator would run
 * it as a formula. A leading apostrophe makes the cell text in Excel, Numbers
 * and Sheets alike (OWASP "CSV injection"). Tab and carriage return are on the
 * same list because some spreadsheets treat them as the start of a cell.
 */
export function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? "" : value instanceof Date ? value.toISOString() : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(header: string[], rows: unknown[][]): string {
  return [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
