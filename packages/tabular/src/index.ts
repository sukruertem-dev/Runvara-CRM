export * from './csv.js';
export * from './zip.js';
export * from './xlsx.js';

import { detectDelimiter, parseCsv } from './csv.js';
import { readXlsx } from './xlsx.js';

/** An uploaded table: XLSX by its signature (`PK`), otherwise CSV text. */
export function readTable(file: Buffer): { format: 'csv' | 'xlsx'; rows: string[][] } {
  if (file.length >= 4 && file[0] === 0x50 && file[1] === 0x4b && file[2] === 0x03 && file[3] === 0x04) return { format: 'xlsx', rows: readXlsx(file) };
  const text = file.toString('utf8');
  return { format: 'csv', rows: parseCsv(text, detectDelimiter(text)) };
}
