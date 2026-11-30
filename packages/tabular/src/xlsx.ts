import type { Cell } from './csv';
import { readZip, ZipWriter, type Sink } from './zip';

// XLSX (Office Open XML spreadsheet) for import and export (P11a). Writing streams the one sheet row by row with
// inline strings, so an export of any size is never held in memory. Reading takes the first sheet of an uploaded
// workbook: shared and inline strings, numbers, booleans; formulas give their cached value.

const esc = (s: string): string =>
  s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c)
    // Characters XML 1.0 does not allow (control characters other than tab, line feed, carriage return) are dropped.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');
const unesc = (s: string): string =>
  s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e: string) =>
    e === 'amp' ? '&' : e === 'lt' ? '<' : e === 'gt' ? '>' : e === 'quot' ? '"' : e === 'apos' ? "'" : String.fromCodePoint(e.startsWith('#x') ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)));

/** `0 → A`, `27 → AB`. */
export function columnName(index: number): string {
  let n = index + 1;
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}
/** `AB12 → 27`. */
function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? 'A';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

const STATIC: Record<string, string> = {
  '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>',
  '_rels/.rels': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
  'xl/_rels/workbook.xml.rels': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
  // Style 1 = bold (the header row).
  'xl/styles.xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf fontId="0"/><xf fontId="1" applyFont="1"/></cellXfs></styleSheet>',
};

/** A one-sheet workbook written as it goes: `header`, then `row` for each record, then `end`. */
export class XlsxWriter {
  private readonly zip: ZipWriter;
  private sheet: { write: (d: string) => Promise<void>; end: () => Promise<void> } | null = null;
  private rowNo = 0;
  private buffered = '';

  constructor(sink: Sink, private readonly sheetName = 'Sheet1') {
    this.zip = new ZipWriter(sink);
  }

  private async flush(force = false): Promise<void> {
    if (!this.sheet || (!force && this.buffered.length < 64_000)) return;
    const chunk = this.buffered;
    this.buffered = '';
    await this.sheet.write(chunk);
  }

  private line(values: readonly Cell[], style: number): string {
    this.rowNo += 1;
    const r = this.rowNo;
    const cells = values.map((v, i) => {
      const ref = `${columnName(i)}${String(r)}`;
      const s = style ? ` s="${String(style)}"` : '';
      if (v === null || v === undefined || v === '') return '';
      if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"${s}><v>${String(v)}</v></c>`;
      if (typeof v === 'boolean') return `<c r="${ref}" t="b"${s}><v>${v ? '1' : '0'}</v></c>`;
      const text = String(v).slice(0, 32_767);
      return `<c r="${ref}" t="inlineStr"${s}><is><t xml:space="preserve">${esc(text)}</t></is></c>`;
    }).join('');
    return `<row r="${String(r)}">${cells}</row>`;
  }

  async header(columns: readonly string[]): Promise<void> {
    for (const [name, xml] of Object.entries(STATIC)) await this.zip.file(name, xml);
    await this.zip.file('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${esc(this.sheetName.slice(0, 31))}" sheetId="1" r:id="rId1"/></sheets></workbook>`);
    this.sheet = this.zip.stream('xl/worksheets/sheet1.xml');
    this.buffered = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData>${this.line(columns, 1)}`;
  }

  async row(values: readonly Cell[]): Promise<void> {
    this.buffered += this.line(values, 0);
    await this.flush();
  }

  async end(): Promise<void> {
    if (!this.sheet) await this.header([]);
    this.buffered += '</sheetData></worksheet>';
    await this.flush(true);
    await this.sheet?.end();
    this.zip.finish();
  }
}

/** The first sheet of a workbook as rows of text (numbers as written, booleans as `TRUE`/`FALSE`). */
export function readXlsx(buf: Buffer): string[][] {
  const files = readZip(buf);
  const text = (n: string): string | undefined => files.get(n)?.toString('utf8');
  const workbook = text('xl/workbook.xml');
  if (!workbook) throw new Error('not a spreadsheet (no workbook)');
  const rels = text('xl/_rels/workbook.xml.rels') ?? '';
  const firstSheetRid = /<sheet\b[^>]*\br:id="([^"]+)"/.exec(workbook)?.[1];
  const target = firstSheetRid ? new RegExp(`<Relationship\\b[^>]*Id="${firstSheetRid}"[^>]*Target="([^"]+)"`).exec(rels)?.[1]
    ?? new RegExp(`<Relationship\\b[^>]*Target="([^"]+)"[^>]*Id="${firstSheetRid}"`).exec(rels)?.[1] : undefined;
  const sheetPath = target ? (target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`) : 'xl/worksheets/sheet1.xml';
  const sheet = text(sheetPath);
  if (!sheet) throw new Error('the workbook has no sheet');
  const shared: string[] = [];
  for (const si of (text('xl/sharedStrings.xml') ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)) {
    shared.push([...(si[1] ?? '').matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => unesc(m[1] ?? '')).join(''));
  }
  const rows: string[][] = [];
  for (const rm of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>|<row\b[^>]*\/>/g)) {
    const row: string[] = [];
    for (const cm of (rm[1] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1] ?? '';
      const body = cm[2] ?? '';
      const ref = /\br="([A-Z]+\d+)"/.exec(attrs)?.[1];
      const type = /\bt="([^"]+)"/.exec(attrs)?.[1];
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let value = '';
      if (type === 's') value = shared[Number(v)] ?? '';
      else if (type === 'inlineStr') value = [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => unesc(m[1] ?? '')).join('');
      else if (type === 'b') value = v === '1' ? 'TRUE' : 'FALSE';
      else value = v === undefined ? '' : unesc(v);
      const col = ref ? columnIndex(ref) : row.length;
      while (row.length < col) row.push('');
      row[col] = value;
    }
    if (row.some((c) => c.trim() !== '')) rows.push(row);
  }
  return rows;
}
