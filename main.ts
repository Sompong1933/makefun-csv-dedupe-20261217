// Fastest CSV Dedupe Sprint in Node.
//
// Reads the single /input/<id>.in CSV and writes /output/<id>.out with the
// header once, unchanged, then each data row the first time it occurs, in
// original order. Rows are compared as whole lines (no field parsing, so
// quoted commas, spaces and empty fields all compare byte for byte), one
// trailing empty line is ignored, and every output line ends in a newline.
// With no /input file it reads stdin and writes stdout, for local checks.
//
// Speed: the input is read once into one Buffer and never decoded. Lines
// are found with Buffer.indexOf, hashed while they are scanned, and kept
// in a custom open-addressing table whose slots are (offset, length)
// pairs pointing back into that buffer -- so no string or subarray is
// allocated per row, only the single output Buffer at the end. A slot is
// accepted as the same row only after a full byte-for-byte comparison, so
// a hash collision can never merge two different rows. Kept rows are
// copied straight from the input into the output, each followed by '\n'.

import fs from 'node:fs';

// ---- locate input / output -------------------------------------------------
const inDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
let inputPath: string | null = null;
let outputPath: string | null = null;
try {
  for (const name of fs.readdirSync(inDir)) {
    if (!name.endsWith('.in')) continue;
    inputPath = inDir + '/' + name;
    outputPath = outDir + '/' + name.slice(0, -3) + '.out';
    break;
  }
} catch {
  // No input directory: use stdin/stdout below.
}

// ---- read the whole input in one go ----------------------------------------
const buf: Buffer =
  inputPath !== null ? fs.readFileSync(inputPath) : fs.readFileSync(0);
const n = buf.length;

if (n === 0) {
  // No header, no rows: the deduplicated CSV is empty.
  if (outputPath !== null) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(outputPath, buf);
  }
} else {
  // ---- split off the header ------------------------------------------------
  const headerEnd = buf.indexOf(10); // first '\n', or -1
  const headerLen = headerEnd === -1 ? n : headerEnd;
  const dataStart = headerEnd === -1 ? n : headerEnd + 1;

  // One trailing empty line is ignored: drop a final newline terminator
  // before scanning, which also makes a last blank line vanish while a
  // genuinely kept empty row earlier in the file survives.
  let limit = n;
  if (limit > dataStart && buf[limit - 1] === 10) limit--;

  // ---- hash table of rows seen so far --------------------------------------
  // Capacity from input size (a row is at least a few bytes in practice);
  // the grow path below covers denser inputs, e.g. millions of "a,b" rows.
  let cap = 1024;
  while (cap < 1048576 && cap * 8 < n) cap <<= 1;
  let mask = cap - 1;
  // Per slot: row offset + 1 (0 = empty) and row length, in one array.
  let tab = new Int32Array(cap * 2);
  let seen = 0;

  const grow = (): void => {
    cap <<= 1;
    mask = cap - 1;
    const old = tab;
    tab = new Int32Array(cap * 2);
    for (let s = 0; s < old.length; s += 2) {
      if (old[s] === 0) continue;
      const off = old[s] - 1;
      const len = old[s + 1];
      let h = 2166136261 ^ len;
      for (let k = 0; k < len; k++) h = Math.imul(h ^ buf[off + k], 16777619);
      let slot = h & mask;
      while (tab[slot * 2] !== 0) slot = (slot + 1) & mask;
      tab[slot * 2] = off + 1;
      tab[slot * 2 + 1] = len;
    }
  };

  // Kept rows as (offset, length) pairs, in first-occurrence order.
  let kept = new Int32Array(2048);
  let keptCount = 0;
  let outLen = headerLen + 1; // header plus its newline

  // ---- single dedupe pass ----------------------------------------------------
  let pos = dataStart;
  while (pos < limit) {
    // pos === limit means no data rows remain: either the file was just a
    // header, or its only data line was the ignored trailing empty line.
    let nl = buf.indexOf(10, pos);
    if (nl === -1 || nl > limit) nl = limit;
    const len = nl - pos;

    // FNV-1a over the raw bytes, length mixed in first so rows that are
    // prefixes of each other start from different states.
    let h = 2166136261 ^ len;
    for (let k = 0; k < len; k++) h = Math.imul(h ^ buf[pos + k], 16777619);

    let slot = h & mask;
    let duplicate = false;
    for (;;) {
      const b = slot * 2;
      const stored = tab[b];
      if (stored === 0) {
        tab[b] = pos + 1;
        tab[b + 1] = len;
        seen++;
        break;
      }
      if (tab[b + 1] === len) {
        const off = stored - 1;
        let equal = true;
        for (let k = 0; k < len; k++) {
          if (buf[off + k] !== buf[pos + k]) {
            equal = false;
            break;
          }
        }
        if (equal) {
          duplicate = true;
          break;
        }
      }
      slot = (slot + 1) & mask;
    }

    if (!duplicate) {
      if (keptCount * 2 === kept.length) {
        const bigger = new Int32Array(kept.length * 2);
        bigger.set(kept);
        kept = bigger;
      }
      kept[keptCount * 2] = pos;
      kept[keptCount * 2 + 1] = len;
      keptCount++;
      outLen += len + 1;
      if (seen > cap * 0.7) grow();
    }

    if (nl >= limit) break;
    pos = nl + 1;
    if (pos > limit) break;
    // pos === limit here means the file ended with a blank line that the
    // trailing trim already accounted for: nothing more to scan.
    if (pos === limit && buf[limit - 1] === 10) break;
  }

  // ---- write header + kept rows in one Buffer --------------------------------
  const out = Buffer.allocUnsafe(outLen);
  buf.copy(out, 0, 0, headerLen);
  let w = headerLen;
  out[w++] = 10;
  for (let i = 0; i < keptCount; i++) {
    const off = kept[i * 2];
    const len = kept[i * 2 + 1];
    buf.copy(out, w, off, off + len);
    w += len;
    out[w++] = 10;
  }

  if (outputPath !== null) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(outputPath, out);
  } else {
    process.stdout.write(out);
  }
}
