import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import yazl from 'yazl';

const HEAD = '<?xml version="1.0" encoding="UTF-8"?>';
const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';

/**
 * Escribe un .xlsx válido y mínimo cuyo `sharedStrings.xml` descomprime a ~`sharedMb` MB de textos
 * únicos (comprimen bien, pero con ratio < 100 para pasar el pre-scan). Sirve para probar topes de
 * memoria/descompresión sin cargar el archivo entero en el test.
 */
export async function writeBigSharedStringsXlsx(path: string, sharedMb: number, stringChars = 100): Promise<void> {
  const zip = new yazl.ZipFile();
  const add = (name: string, xml: string) => zip.addBuffer(Buffer.from(xml, 'utf8'), name);
  add('[Content_Types].xml', `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`);
  add('_rels/.rels', `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  add('xl/workbook.xml', `${HEAD}<workbook ${NS} xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Hoja1" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  add('xl/_rels/workbook.xml.rels', `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);
  add('xl/styles.xml', `${HEAD}<styleSheet ${NS}><cellXfs count="1"><xf numFmtId="0"/></cellXfs></styleSheet>`);
  add('xl/worksheets/sheet1.xml', `${HEAD}<worksheet ${NS}><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2"><v>1</v></c></row></sheetData></worksheet>`);
  const total = sharedMb * 1024 * 1024;
  const pad = 'x'.repeat(Math.max(stringChars - 8, 0));
  function* chunks(): Generator<string> {
    yield `${HEAD}<sst ${NS}>`;
    let bytes = 0;
    for (let i = 0; bytes < total; i++) {
      const s = `<si><t>${String(i).padStart(8, '0')}${pad}</t></si>`;
      bytes += s.length;
      yield s;
    }
    yield '</sst>';
  }
  zip.addReadStream(Readable.from(chunks()), 'xl/sharedStrings.xml');
  zip.end();
  const out = createWriteStream(path);
  zip.outputStream.pipe(out);
  await once(out, 'close');
}
