import { inflateRawSync } from 'node:zlib';

// Reads the text and tables of the schedule documents the council attaches to its notices (HWP 5 and HWPX). Only text, table
// positions and merged cells are read; pictures, formulas and formatting are ignored. A document that is encrypted, damaged
// or larger than the limits is rejected with an error, and the caller keeps the official link to the notice.
const MAX_INPUT = 20 * 1024 * 1024; const MAX_SECTION = 32 * 1024 * 1024; const MAX_CELLS = 20000;
const invalid = message => new Error('문서를 읽지 못했습니다: ' + message);
const inflate = data => inflateRawSync(data, { maxOutputLength: MAX_SECTION });

// Compound File Binary (the container of HWP 5): returns a reader of streams by their path.
function compoundFile(data) {
  if (data.length < 512 || data.readUInt32BE(0) !== 0xD0CF11E0 || data.readUInt32BE(4) !== 0xA1B11AE1) throw invalid('HWP 형식이 아닙니다.');
  const size = 1 << data.readUInt16LE(30); const miniSize = 1 << data.readUInt16LE(32);
  if (![512, 4096].includes(size) || miniSize !== 64) throw invalid('구획 크기');
  const sector = id => {
    const start = (id + 1) * size;
    if (start + size > data.length + size) throw invalid('구획 위치');
    return data.subarray(start, start + size);
  };
  const limit = Math.ceil(data.length / size) + 1;
  const tables = []; for (let i = 0; i < 109; i++) { const id = data.readUInt32LE(76 + i * 4); if (id < 0xFFFFFFFA) tables.push(id); }
  let next = data.readUInt32LE(68);
  for (let guard = 0; next < 0xFFFFFFFA; guard++) {
    if (guard > limit) throw invalid('구획 목록');
    const block = sector(next);
    for (let i = 0; i < size / 4 - 1; i++) { const id = block.readUInt32LE(i * 4); if (id < 0xFFFFFFFA) tables.push(id); }
    next = block.readUInt32LE(size - 4);
  }
  const fat = Buffer.concat(tables.map(sector));
  const chain = (first, table, read, max) => {
    const parts = []; let id = first;
    while (id < 0xFFFFFFFA) {
      if (parts.length > max || id * 4 + 4 > table.length) throw invalid('구획 연결');
      parts.push(read(id)); id = table.readUInt32LE(id * 4);
    }
    return Buffer.concat(parts);
  };
  const directory = chain(data.readUInt32LE(48), fat, sector, limit);
  const entries = [];
  for (let at = 0; at + 128 <= directory.length; at += 128) {
    const length = directory.readUInt16LE(at + 64);
    entries.push({ name: length > 2 && length <= 64 ? directory.toString('utf16le', at, at + length - 2) : '', type: directory[at + 66],
      left: directory.readUInt32LE(at + 68), right: directory.readUInt32LE(at + 72), child: directory.readUInt32LE(at + 76),
      start: directory.readUInt32LE(at + 116), size: directory.readUInt32LE(at + 120) });
  }
  if (!entries.length) throw invalid('목록이 없습니다.');
  const paths = new Map(); const seen = new Set();
  const pending = [[entries[0].child, '']];
  while (pending.length) {
    const [id, parent] = pending.pop(); const entry = entries[id];
    if (!entry || seen.has(id)) continue; seen.add(id);
    paths.set(parent + entry.name, entry);
    pending.push([entry.left, parent], [entry.right, parent]);
    if (entry.type === 1) pending.push([entry.child, parent + entry.name + '/']);
  }
  const miniTable = chain(data.readUInt32LE(60), fat, sector, limit);
  const mini = chain(entries[0].start, fat, sector, limit);
  return path => {
    const entry = paths.get(path); if (!entry || entry.type !== 2) return null;
    const content = entry.size < 4096 ? chain(entry.start, miniTable, id => mini.subarray(id * 64, id * 64 + 64), mini.length / 64 + 1)
      : chain(entry.start, fat, sector, limit);
    return content.subarray(0, entry.size);
  };
}

// The blocks of a document in reading order: { text } for a paragraph, { cells } for a table.
class Blocks {
  constructor() { this.list = []; this.open = []; this.count = 0; }
  text(value) {
    const cell = this.open.at(-1)?.cell;
    if (cell) cell.lines.push(value); else if (!this.open.length && value.trim()) this.list.push({ text: value });
  }
  startTable(level) { this.open.push({ level, cells: [], cell: null }); }
  cell(position) {
    if (++this.count > MAX_CELLS) throw invalid('표가 너무 큽니다.');
    const cell = { ...position, lines: [] }; const table = this.open.at(-1); table.cells.push(cell); table.cell = cell; return cell;
  }
  endTable() {
    const table = this.open.pop(); const outer = this.open.at(-1)?.cell;
    // A table inside a cell belongs to the text of that cell.
    if (outer) outer.lines.push(...table.cells.flatMap(cell => cell.lines));
    else if (table.cells.length) this.list.push({ cells: table.cells.map(({ lines, ...cell }) => ({ ...cell, text: lines.join('\n') })) });
  }
}

const PARA_HEADER = 66; const PARA_TEXT = 67; const CTRL_HEADER = 71; const LIST_HEADER = 72; const TABLE = 77;
const SINGLE = new Set([0, 10, 13, 24, 25, 26, 27, 28, 29, 30, 31]);
function paragraphText(data) {
  let text = '';
  for (let at = 0; at + 1 < data.length;) {
    const code = data.readUInt16LE(at);
    if (code >= 32) { text += String.fromCharCode(code); at += 2; continue; }
    if (code === 10) text += '\n'; else if (code === 9 || code === 30 || code === 31) text += ' '; else if (code === 24) text += '-';
    // Every other control character occupies eight characters (its number, 12 bytes of data and its number again).
    at += SINGLE.has(code) ? 2 : 16;
  }
  return text;
}
function readHwp(data) {
  const stream = compoundFile(data);
  const header = stream('FileHeader');
  if (!header || header.length < 40 || !header.toString('latin1', 0, 17).startsWith('HWP Document File')) throw invalid('HWP 머리글');
  const flags = header.readUInt32LE(36);
  if (flags & 0b110) throw invalid('암호 또는 배포용 문서입니다.');
  const blocks = new Blocks();
  for (let index = 0; index < 256; index++) {
    const raw = stream('BodyText/Section' + index); if (!raw) break;
    const body = flags & 1 ? inflate(raw) : raw;
    for (let at = 0; at + 4 <= body.length;) {
      const word = body.readUInt32LE(at); at += 4;
      const tag = word & 0x3FF; const level = (word >>> 10) & 0x3FF; let size = word >>> 20;
      if (size === 0xFFF) { if (at + 4 > body.length) throw invalid('기록 길이'); size = body.readUInt32LE(at); at += 4; }
      if (at + size > body.length) throw invalid('기록 범위');
      const record = body.subarray(at, at + size); at += size;
      while (blocks.open.length && level <= blocks.open.at(-1).level) blocks.endTable();
      const table = blocks.open.at(-1);
      if (tag === CTRL_HEADER && size >= 4 && record.readUInt32LE(0) === 0x74626C20) blocks.startTable(level);
      else if (tag === TABLE && table && level === table.level + 1) table.ready = true;
      else if (tag === LIST_HEADER && table?.ready && level === table.level + 1 && size >= 16)
        blocks.cell({ col: record.readUInt16LE(8), row: record.readUInt16LE(10), colSpan: record.readUInt16LE(12) || 1, rowSpan: record.readUInt16LE(14) || 1 });
      else if (tag === PARA_TEXT) blocks.text(paragraphText(record));
      else if (tag === PARA_HEADER && size >= 4 && (record.readUInt32LE(0) & 0x7FFFFFFF) <= 1) blocks.text('');
    }
    while (blocks.open.length) blocks.endTable();
  }
  return blocks.list;
}

function zipEntries(data) {
  let end = data.length - 22; const floor = Math.max(0, data.length - 65557);
  while (end >= floor && data.readUInt32LE(end) !== 0x06054B50) end--;
  if (end < floor) throw invalid('HWPX 형식이 아닙니다.');
  const entries = new Map(); let at = data.readUInt32LE(end + 16);
  for (let i = data.readUInt16LE(end + 10); i > 0; i--) {
    if (at + 46 > data.length || data.readUInt32LE(at) !== 0x02014B50) throw invalid('압축 목록');
    const nameLength = data.readUInt16LE(at + 28);
    entries.set(data.toString('utf8', at + 46, at + 46 + nameLength), { method: data.readUInt16LE(at + 10), size: data.readUInt32LE(at + 20), offset: data.readUInt32LE(at + 42) });
    at += 46 + nameLength + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
  }
  return name => {
    const entry = entries.get(name); if (!entry) return null;
    if (entry.offset + 30 > data.length) throw invalid('압축 위치');
    const start = entry.offset + 30 + data.readUInt16LE(entry.offset + 26) + data.readUInt16LE(entry.offset + 28);
    const raw = data.subarray(start, start + entry.size);
    if (entry.method === 0) return raw; if (entry.method === 8) return inflate(raw);
    throw invalid('압축 방식');
  };
}
const decode = text => text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (all, hex, number, name) =>
  name ? { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[name.toLowerCase()] : String.fromCodePoint(Math.min(hex ? parseInt(hex, 16) : Number(number), 0x10FFFF)));
function readHwpx(data) {
  const file = zipEntries(data); const blocks = new Blocks(); let sections = 0;
  for (let index = 0; index < 256; index++) {
    const xml = file('Contents/section' + index + '.xml')?.toString('utf8'); if (!xml) break; sections++;
    const paragraphs = []; let inText = 0;
    for (const match of xml.matchAll(/<(\/?)(?:\w+:)?(\w+)([^>]*?)(\/?)>|([^<]+)/g)) {
      const [, closing, name, attributes, empty, text] = match;
      if (text !== undefined) { if (inText && paragraphs.length) paragraphs.at(-1).text += decode(text); continue; }
      const attribute = key => Number(new RegExp('\\b' + key + '="(\\d+)"').exec(attributes)?.[1] ?? NaN);
      if (name === 't' && !empty) inText += closing ? -1 : 1;
      else if (name === 'p' && !empty) { if (closing) { const done = paragraphs.pop(); if (done) blocks.text(done.text); } else paragraphs.push({ text: '' }); }
      else if ((name === 'lineBreak' || name === 'tab' || name === 'nbSpace' || name === 'fwSpace') && inText && !closing && paragraphs.length) paragraphs.at(-1).text += name === 'lineBreak' ? '\n' : ' ';
      else if (name === 'tbl' && !empty) { if (closing) { if (blocks.open.length) blocks.endTable(); } else blocks.startTable(0); }
      else if (name === 'tc' && !closing && blocks.open.length) blocks.cell({ col: 0, row: 0, colSpan: 1, rowSpan: 1 });
      else if (name === 'cellAddr' && blocks.open.at(-1)?.cell) Object.assign(blocks.open.at(-1).cell, { col: attribute('colAddr') || 0, row: attribute('rowAddr') || 0 });
      else if (name === 'cellSpan' && blocks.open.at(-1)?.cell) Object.assign(blocks.open.at(-1).cell, { colSpan: attribute('colSpan') || 1, rowSpan: attribute('rowSpan') || 1 });
    }
    while (blocks.open.length) blocks.endTable();
  }
  if (!sections) throw invalid('HWPX 본문이 없습니다.');
  return blocks.list;
}

export function readHangul(input) {
  const data = Buffer.from(input.buffer ?? input, input.byteOffset ?? 0, input.byteLength ?? input.length);
  if (data.length > MAX_INPUT) throw invalid('크기 제한을 넘었습니다.');
  try { return data.length > 4 && data.readUInt32LE(0) === 0x04034B50 ? readHwpx(data) : readHwp(data); }
  catch (error) { throw error.message?.startsWith('문서를 읽지 못했습니다') ? error : invalid('손상된 문서입니다.'); }
}
