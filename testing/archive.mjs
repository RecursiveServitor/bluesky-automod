// The extension builder uses stored ZIP entries without extra fields.
export function unpack(bytes) {
  const entries = new Map();
  let offset = 0;
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    const start = offset + 30;
    const end = start + bytes.readUInt16LE(offset + 26);
    const next = end + bytes.readUInt32LE(offset + 18);
    entries.set(bytes.toString('utf8', start, end), bytes.subarray(end, next));
    offset = next;
  }
  return entries;
}
