// CSV (RFC 4180) for import and export (P11a, docs/p11-plan.md §2–3). Excel in Turkish locales writes `;` as the
// separator: the separator is detected from the header line. Exports start with a UTF-8 BOM so Excel reads Turkish
// characters right.

export const BOM = '\uFEFF';

/** `,` or `;` (or a tab), whichever splits the first line into the most fields outside quotes. */
export function detectDelimiter(text: string): ',' | ';' | '\t' {
  const firstLine = text.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] ?? '';
  const count = (d: string): number => {
    let n = 0;
    let quoted = false;
    for (const ch of firstLine) {
      if (ch === '"') quoted = !quoted;
      else if (ch === d && !quoted) n += 1;
    }
    return n;
  };
  const c = count(','), s = count(';'), t = count('\t');
  return s > c && s >= t ? ';' : t > c && t > s ? '\t' : ',';
}

/** Rows of a CSV text: quoted fields, doubled quotes, separators and line breaks inside quotes; empty lines skipped. */
export function parseCsv(text: string, delimiter: string = detectDelimiter(text)): string[][] {
  const src = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src.charAt(i);
    if (quoted) {
      if (ch === '"' && src.charAt(i + 1) === '"') { field += '"'; i += 1; } else if (ch === '"') quoted = false; else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) { row.push(field); field = ''; } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src.charAt(i + 1) === '\n') i += 1;
      row.push(field); field = '';
      if (row.some((f) => f !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((f) => f !== '')) rows.push(row);
  return rows;
}

export type Cell = string | number | boolean | null | undefined;

/** One CSV cell: quoted when it holds the separator, a quote or a line break. A leading `=`, `+`, `-` or `@` is
 *  prefixed with `'` so a spreadsheet does not run it as a formula (CSV injection). */
export function csvCell(v: Cell, delimiter = ','): string {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'string' ? v : String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return s.includes(delimiter) || /["\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvLine(values: readonly Cell[], delimiter = ','): string {
  return `${values.map((v) => csvCell(v, delimiter)).join(delimiter)}\r\n`;
}
