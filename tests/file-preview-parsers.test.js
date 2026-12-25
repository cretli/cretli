import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyFile, decodeTextBuffer, formatFileBytes, formatFileDisplayName, getFileExtension, hasStructuredFilePreview, mimeTypeForFilePath } from '../app_front/lib/filePreview/fileTypes.js';
import { detectCsvDelimiter, filterCsvRows, parseCsv, sortCsvRows } from '../app_front/lib/filePreview/csvParser.js';
import { parseJsonPreview } from '../app_front/lib/filePreview/jsonParser.js';
import { collectInlineFileRefs, filePathToUploadRef, stripScreenshotMarkers } from '../app_front/features/chat/history/services/inlineImages.js';

test('file classification and upload display names handle generated upload paths and formats', () => {
  assert.equal(getFileExtension('/tmp/40369824-7412-4157-a52a-468da88b9e28.file.csv'), 'csv');
  assert.equal(formatFileDisplayName('40369824-7412-4157-a52a-468da88b9e28.file.csv'), '40369824….csv');
  assert.equal(formatFileDisplayName('/workspace/data/statement.csv'), 'statement.csv');
  assert.equal(formatFileDisplayName('40369824-7412-4157-a52a-468da88b9e28.file.csv', 'export.csv'), 'export.csv');

  assert.equal(classifyFile('export.csv').kind, 'csv');
  assert.equal(classifyFile('export.csv').icon, 'mdi-file-delimited-outline');
  assert.equal(classifyFile('report.pdf').kind, 'pdf');
  assert.equal(classifyFile('report.pdf').inlineMedia, true);
  assert.equal(classifyFile('events.jsonl').kind, 'jsonl');
  assert.equal(classifyFile('archive.zip').kind, 'archive');
  assert.equal(classifyFile('vector.svg').inlineMedia, false);
  assert.equal(classifyFile('report.html').kind, 'html');
  assert.equal(classifyFile('report.html').badge, 'HTML');
  assert.equal(classifyFile('report.html').inlineMedia, false);
  assert.equal(classifyFile('report.html').supportsParsedToggle, true);
  assert.equal(classifyFile('index.htm').kind, 'html');
  assert.equal(hasStructuredFilePreview('transactions.csv'), true);
  assert.equal(hasStructuredFilePreview('config.json'), true);
  assert.equal(hasStructuredFilePreview('README.md'), true);
  assert.equal(hasStructuredFilePreview('report.html'), true);
  assert.equal(hasStructuredFilePreview('index.htm'), true);
  assert.equal(hasStructuredFilePreview('notes.txt'), false);
  assert.equal(formatFileBytes(512), '512 B');
  assert.equal(formatFileBytes(2048), '2.0 KB');
  assert.equal(formatFileBytes(3 * 1024 * 1024), '3.0 MB');
  assert.equal(mimeTypeForFilePath('statement.pdf'), 'application/pdf');
  assert.equal(mimeTypeForFilePath('clip.mp4'), 'video/mp4');
  assert.equal(mimeTypeForFilePath('audio.mp3'), 'audio/mpeg');
  assert.equal(mimeTypeForFilePath('page.html'), '');
});

test('decodeTextBuffer handles UTF-8 BOM, Windows-1250 Polish bank CSVs and binary detection', () => {
  const utf8Bom = Buffer.from('\uFEFFData;Kwota\n2026-01-01;12,50', 'utf8');
  const decodedUtf8 = decodeTextBuffer(utf8Bom);
  assert.equal(decodedUtf8.binary, false);
  assert.equal(decodedUtf8.encoding, 'utf-8');
  assert.equal(decodedUtf8.text, 'Data;Kwota\n2026-01-01;12,50');

  // Windows-1250 bytes for "Przelew źródłowy" (0x9F = ź, 0xF3 = ó, 0xB3 = ł).
  const win1250 = Uint8Array.from([0x50, 0x72, 0x7a, 0x65, 0x6c, 0x65, 0x77, 0x20, 0x9f, 0x72, 0xf3, 0x64, 0xb3, 0x6f, 0x77, 0x79]);
  const decodedWin = decodeTextBuffer(win1250);
  assert.equal(decodedWin.binary, false);
  assert.equal(decodedWin.encoding, 'windows-1250');
  assert.equal(decodedWin.text, 'Przelew źródłowy');

  const binary = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x14]);
  assert.equal(decodeTextBuffer(binary).binary, true);
});

test('CSV parser detects semicolon bank exports with metadata preamble, quotes and embedded newlines', () => {
  const bankCsv = [
    'Lista transakcji',
    'Konto;PL001234',
    '',
    'Data;Opis;Kwota;Waluta',
    '2026-10-01;"Sklep ""Alfa""\nFaktura 1";"-123,45";PLN',
    '2026-10-02;Wypłata;"2500,00";PLN',
  ].join('\r\n');

  assert.equal(detectCsvDelimiter(bankCsv), ';');
  const parsed = parseCsv(bankCsv);
  assert.equal(parsed.delimiter, ';');
  assert.equal(parsed.suggestedHeaderRow, 3);
  assert.equal(parsed.columnCount, 4);
  assert.equal(parsed.rows[3][0], 'Data');
  assert.equal(parsed.rows[4][1], 'Sklep "Alfa"\nFaktura 1');
  assert.equal(parsed.rows[4][2], '-123,45');
  assert.equal(parsed.rows[5][2], '2500,00');

  const indexed = parsed.rows.slice(4).map((cells, index) => ({ index, cells }));
  const sortedDesc = sortCsvRows(indexed, 2, 'desc');
  assert.equal(sortedDesc[0].cells[2], '2500,00');
  assert.equal(sortedDesc[1].cells[2], '-123,45');

  const filtered = filterCsvRows(indexed, 'alfa');
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].cells[0], '2026-10-01');
});

test('CSV parser respects explicit delimiter, TSV extension and maxRows truncation', () => {
  assert.equal(detectCsvDelimiter('a\tb\tc\n1\t2\t3', 'tsv'), '\t');
  const parsed = parseCsv('a|b\n1|2\n3|4\n5|6', { delimiter: '|', maxRows: 2 });
  assert.equal(parsed.delimiter, '|');
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.totalRows, 4);
  assert.equal(parsed.truncated, true);
});

test('JSON and JSONL parser extracts tree, pretty output and tabular arrays', () => {
  const jsonArray = parseJsonPreview('[{"id":1,"name":"Alice"},{"id":2,"name":"Bob","role":"admin"}]', 'json');
  assert.equal(jsonArray.ok, true);
  assert.equal(jsonArray.summary, '[2]');
  assert.equal(jsonArray.isTabular, true);
  assert.deepEqual(jsonArray.columns, ['id', 'name', 'role']);
  assert.deepEqual(jsonArray.rows[1], ['2', 'Bob', 'admin']);

  const jsonl = parseJsonPreview('{"a":1,"b":"x"}\nnot-json\n{"a":2,"b":"y"}\n', 'jsonl');
  assert.equal(jsonl.ok, true);
  assert.equal(jsonl.invalidLines, 1);
  assert.equal(jsonl.isTabular, true);
  assert.equal(jsonl.rows.length, 2);

  assert.equal(parseJsonPreview('{broken', 'json').ok, false);
});

test('inline [File: ...] markers resolve Cretli upload URLs and strip cleanly from chat text', () => {
  const uploadPath = '/workspace/cretli/data/uploads/40369824-7412-4157-a52a-468da88b9e28.file.csv';
  const pdfPath = '/workspace/cretli/data/uploads/11111111-2222-3333-4444-555555555555.file.pdf';
  const externalPath = '/tmp/not-an-upload/report.csv';

  assert.deepEqual(filePathToUploadRef(uploadPath), {
    filename: '40369824-7412-4157-a52a-468da88b9e28.file.csv',
    href: '/api/uploads/40369824-7412-4157-a52a-468da88b9e28.file.csv',
  });
  assert.equal(filePathToUploadRef(externalPath), null);

  const msg = `Check these statements\n[File: ${uploadPath}]\n[File: ${pdfPath}]\n[File: ${externalPath}]`;
  const refs = collectInlineFileRefs(msg);
  assert.equal(refs.length, 2);
  assert.equal(refs[0].badge, 'CSV');
  assert.equal(refs[0].label, '40369824….csv');
  assert.equal(refs[1].badge, 'PDF');
  assert.equal(refs[1].href, '/api/uploads/11111111-2222-3333-4444-555555555555.file.pdf');

  const stripped = stripScreenshotMarkers(msg);
  assert.equal(stripped, `Check these statements\n\n[File: ${externalPath}]`);
  assert.equal(stripScreenshotMarkers(`Check statement\n[File: ${uploadPath}]`), 'Check statement');
});
