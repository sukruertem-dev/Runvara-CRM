import { describe, expect, it } from 'vitest';
import { csvLine, detectDelimiter, parseCsv, readTable, readXlsx, readZip, XlsxWriter, ZipWriter } from './index';

const collect = () => {
  const parts: Buffer[] = [];
  return { sink: (b: Buffer) => { parts.push(b); }, buf: () => Buffer.concat(parts) };
};

describe('csv', () => {
  it('parses quotes, separators and line breaks; detects the Turkish Excel separator', () => {
    expect(parseCsv('ad,not\r\n"Şule, Ç.","dedi ki ""merhaba""\nyeni satır"\r\n\r\nİsmail,')).toEqual([['ad', 'not'], ['Şule, Ç.', 'dedi ki "merhaba"\nyeni satır'], ['İsmail', '']]);
    expect(detectDelimiter('\uFEFFAd;Soyad;"a,b"\n1;2;3')).toBe(';');
    expect(parseCsv('\uFEFFAd;Soyad\nIşık;Öztürk')).toEqual([['Ad', 'Soyad'], ['Işık', 'Öztürk']]);
  });

  it('writes cells safely: quoting, and no formulas from text', () => {
    expect(csvLine(['a,b', 'x"y', 3, null, '=HYPERLINK("x")', '-5', true])).toBe('"a,b","x""y",3,,"\'=HYPERLINK(""x"")",\'-5,true\r\n');
    expect(parseCsv(csvLine(['Çağrı; not', 'satır\nsonu'], ';'), ';')).toEqual([['Çağrı; not', 'satır\nsonu']]);
  });
});

describe('xlsx', () => {
  it('writes a streamed workbook that reads back the same (Turkish text, numbers, booleans, gaps, XML characters)', async () => {
    const out = collect();
    const w = new XlsxWriter(out.sink, 'Kişiler');
    await w.header(['Ad', 'Tutar', 'Aktif', 'Not']);
    await w.row(['Şükrü Güneş', 1250.5, true, '<b>&"\'</b>']);
    await w.row(['İpek', null, false, 'satır\nsonu']);
    for (let i = 0; i < 3000; i += 1) await w.row([`Kişi ${String(i)}`, i, i % 2 === 0, 'x'.repeat(40)]);
    await w.end();
    const rows = readXlsx(out.buf());
    expect(rows[0]).toEqual(['Ad', 'Tutar', 'Aktif', 'Not']);
    expect(rows[1]).toEqual(['Şükrü Güneş', '1250.5', 'TRUE', '<b>&"\'</b>']);
    expect(rows[2]).toEqual(['İpek', '', 'FALSE', 'satır\nsonu']);
    expect(rows).toHaveLength(3003);
    expect(rows.at(-1)).toEqual(['Kişi 2999', '2999', 'FALSE', 'x'.repeat(40)]);
    const files = readZip(out.buf());
    expect([...files.keys()]).toEqual(expect.arrayContaining(['[Content_Types].xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml', 'xl/styles.xml']));
    expect(files.get('xl/workbook.xml')?.toString()).toContain('name="Kişiler"');
  });

  it('reads shared strings and sparse cells as Excel writes them; refuses what is not a workbook or unpacks too large', async () => {
    const out = collect();
    const zip = new ZipWriter(out.sink);
    await zip.file('xl/workbook.xml', '<workbook xmlns:r="r"><sheets><sheet name="A" sheetId="1" r:id="rId7"/></sheets></workbook>');
    await zip.file('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId7" Type="ws" Target="worksheets/data.xml"/></Relationships>');
    await zip.file('xl/sharedStrings.xml', '<sst><si><t>E-posta</t></si><si><r><t>Ay</t></r><r><t>şe</t></r></si><si><t>a&amp;b</t></si></sst>');
    await zip.file('xl/worksheets/data.xml', '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"/><row r="3"><c r="B3"><f>1+1</f><v>2</v></c><c r="C3" t="s"><v>2</v></c></row></sheetData></worksheet>');
    zip.finish();
    expect(readXlsx(out.buf())).toEqual([['E-posta', '', 'Ayşe'], ['', '2', 'a&b']]);
    expect(readTable(out.buf()).format).toBe('xlsx');
    expect(readTable(Buffer.from('a;b\n1;2')).rows).toEqual([['a', 'b'], ['1', '2']]);
    expect(() => readXlsx(Buffer.from('not a zip'))).toThrow('not a zip file');
    const big = collect();
    const z2 = new ZipWriter(big.sink);
    await z2.file('x', Buffer.alloc(2_000_000));
    z2.finish();
    expect(() => readZip(big.buf(), 1_000_000)).toThrow('more than allowed');
  });
});
