import fs from 'node:fs';

export function* reverseFileLines(file, { allowShortRead = false } = {}) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return;
    const chunkSize = 64 * 1024;
    let end = size;
    const fragments = [];
    while (end > 0) {
      const start = Math.max(0, end - chunkSize);
      const chunk = Buffer.allocUnsafe(end - start);
      let read = 0;
      while (read < chunk.length) {
        const count = fs.readSync(fd, chunk, read, chunk.length - read, start + read);
        if (count <= 0) {
          if (!allowShortRead) throw new Error('Unexpected end of state log');
          break;
        }
        read += count;
      }
      if (read === 0) break;
      let right = read;
      while (right > 0) {
        const newline = chunk.lastIndexOf(0x0a, right - 1);
        if (newline < 0 && start > 0) {
          // Keep split UTF-8 bytes until the beginning of the row is known.
          fragments.push(chunk.subarray(0, right));
          break;
        }
        let line;
        if (fragments.length) {
          fragments.push(chunk.subarray(newline + 1, right));
          line = Buffer.concat(fragments.reverse()).toString('utf8');
          fragments.length = 0;
        } else {
          line = chunk.toString('utf8', newline + 1, right);
        }
        yield line;
        right = newline;
      }
      end = start;
    }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return;
    throw error;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* best effort */ } }
  }
}
