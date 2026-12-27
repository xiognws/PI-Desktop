/**
 * Turn an .xlsx workbook into Markdown pipe tables the host recipe extractor
 * already understands. No third-party dependency: an xlsx is a ZIP of XML and
 * the browser can inflate the deflate-raw entries via DecompressionStream.
 *
 * Only the text is needed — contract entries quote table rows, and the host's
 * recipe_extract reads `| a | b |` tables. If inflate is unavailable (older
 * webview), callers fall back to the existing binary metadata path.
 */

type ZipEntry = { name: string; data: Uint8Array };

const decoder = new TextDecoder("utf-8");

/** Read a little-endian uint16/uint32 from a byte array. */
function u16(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8);
}
function u32(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

/** Parse the ZIP central directory and return every stored entry's bytes. */
async function unzip(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>();
  // Find End Of Central Directory (signature 0x06054b50).
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0 && i >= bytes.length - 65558; i--) {
    if (u32(bytes, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a zip");
  const count = u16(bytes, eocd + 10);
  let off = u32(bytes, eocd + 16);
  for (let n = 0; n < count; n++) {
    if (u32(bytes, off) !== 0x02014b50) throw new Error("bad central directory");
    const method = u16(bytes, off + 10);
    const compSize = u32(bytes, off + 20);
    const nameLen = u16(bytes, off + 28);
    const extraLen = u16(bytes, off + 30);
    const commentLen = u16(bytes, off + 32);
    const localOff = u32(bytes, off + 42);
    const name = decoder.decode(bytes.subarray(off + 46, off + 46 + nameLen));
    // Local header: 30 bytes + name + extra, then the compressed payload.
    const lNameLen = u16(bytes, localOff + 26);
    const lExtraLen = u16(bytes, localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const raw = bytes.subarray(start, start + compSize);
    let data: Uint8Array;
    if (method === 0) {
      data = raw;
    } else if (method === 8) {
      data = await inflateRaw(raw);
    } else {
      throw new Error(`unsupported zip method ${method}`);
    }
    out.set(name, data);
    off += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

async function inflateRaw(raw: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([raw as BlobPart]).stream().pipeThrough(
    new DecompressionStream("deflate-raw"),
  );
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

/** Very small XML text extraction: all <t> nodes in document order. */
function sharedStrings(xml: string): string[] {
  const out: string[] = [];
  const re = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const texts: string[] = [];
    const tre = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let t: RegExpExecArray | null;
    while ((t = tre.exec(m[1]))) texts.push(decodeEntities(t[1]));
    out.push(texts.join(""));
  }
  return out;
}

function decodeEntities(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&");
}

type Cell = { ref: string; value: string };
type Row = { cells: Cell[] };

function columnIndex(ref: string): number {
  const m = /^([A-Z]+)/.exec(ref);
  if (!m) return 0;
  let n = 0;
  for (const ch of m[1]) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Parse one worksheet into rows of cell strings, preserving column gaps. */
function sheetRows(xml: string, ss: string[]): Row[] {
  const rows: Row[] = [];
  const re = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const cells: Cell[] = [];
    const cre = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let c: RegExpExecArray | null;
    while ((c = cre.exec(m[1]))) {
      const attrs = c[1];
      const body = c[2] ?? "";
      const refM = /r="([A-Z]+\d+)"/.exec(attrs);
      const ref = refM ? refM[1] : "";
      const typeM = /t="([^"]+)"/.exec(attrs);
      const type = typeM ? typeM[1] : "n";
      let value = "";
      if (type === "inlineStr") {
        const tm = /<t\b[^>]*>([\s\S]*?)<\/t>/.exec(body);
        if (tm) value = decodeEntities(tm[1]);
      } else {
        const vm = /<v>([\s\S]*?)<\/v>/.exec(body);
        if (vm) {
          value = decodeEntities(vm[1]);
          if (type === "s") {
            const i = Number(value);
            value = ss[i] ?? value;
          }
        }
      }
      cells.push({ ref, value: (value || "").replace(/[\r\n]+/g, " ").trim() });
    }
    if (cells.length) rows.push({ cells });
  }
  return rows;
}

function rowsToPipe(rows: Row[]): string {
  if (!rows.length) return "";
  let width = 0;
  for (const r of rows) {
    for (const cell of r.cells) width = Math.max(width, columnIndex(cell.ref) + 1);
  }
  width = Math.max(1, Math.min(width, 64));
  const lines: string[] = [];
  for (const r of rows) {
    const cols = new Array<string>(width).fill("");
    for (const cell of r.cells) {
      const i = columnIndex(cell.ref);
      if (i < width) cols[i] = cell.value.replace(/\|/g, "/");
    }
    lines.push("| " + cols.join(" | ") + " |");
    if (lines.length === 1) lines.push("| " + new Array(width).fill("---").join(" | ") + " |");
  }
  return lines.join("\n");
}

/**
 * Convert an .xlsx ArrayBuffer to pipe-table text (one table per worksheet).
 * Returns null when the bytes are not a readable xlsx, so callers can fall back.
 */
export async function xlsxToText(buffer: ArrayBuffer): Promise<string | null> {
  try {
    const entries = await unzip(new Uint8Array(buffer));
    if (![...entries.keys()].some((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))) {
      return null;
    }
    const ssXml = entries.get("xl/sharedStrings.xml");
    const ss = ssXml ? sharedStrings(decoder.decode(ssXml)) : [];
    const sheets = [...entries.entries()]
      .filter(([n]) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
      .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
    const tables: string[] = [];
    for (const [, xml] of sheets) {
      const pipe = rowsToPipe(sheetRows(decoder.decode(xml), ss));
      if (pipe) tables.push(pipe);
    }
    return tables.length ? tables.join("\n\n") : null;
  } catch {
    return null;
  }
}

export function isXlsx(name: string): boolean {
  return /\.xlsx$/i.test(name);
}
