import { createReadStream } from 'node:fs';
import { mkdir, open, truncate } from 'node:fs/promises';
import { dirname } from 'node:path';

// Keep the original JSONL format. Byte offsets point at complete records, so
// arbitrary Unicode and escaped newlines need no separate content sidecar.
export class Journal {
  offset = 0;
  constructor(path, warn) {
    this.path = path;
    this.warn = warn;
  }
  async disable(error) {
    this.path = undefined;
    this.warn(`Graph persistence disabled: ${error.message}`);
    await this.close();
  }
  async restore(accept) {
    if (!this.path) return;
    const stream = createReadStream(this.path, {highWaterMark:256 * 1024});
    let parts = [];
    try {
      for await (const chunk of stream) {
        let start = 0;
        for (let end; (end = chunk.indexOf(10, start)) !== -1; start = end + 1) {
          let line = chunk.subarray(start, end);
          if (parts.length) {
            parts.push(line);
            line = Buffer.concat(parts);
            parts = [];
          }
          accept(JSON.parse(line.toString()), {offset:this.offset, length:line.length});
          this.offset += line.length + 1;
        }
        if (start < chunk.length) parts.push(chunk.subarray(start));
      }
      if (parts.length) await truncate(this.path, this.offset);
    } catch (error) {
      if (error.code !== 'ENOENT') await this.disable(error);
    }
  }
  async append(event) {
    if (!this.path) return;
    try {
      if (!this.handle) {
        await mkdir(dirname(this.path), {recursive:true, mode:0o700});
        this.handle = await open(this.path, 'a', 0o600);
      }
      const line = Buffer.from(JSON.stringify(event) + '\n');
      await this.handle.writeFile(line);
      const location = {offset:this.offset, length:line.length - 1};
      this.offset += line.length;
      return location;
    } catch (error) {
      await this.disable(error);
    }
  }
  async close() {
    await this.handle?.close();
    this.handle = undefined;
  }
}

export async function readContent(path, location) {
  if (typeof location === 'string') return location;
  if (!location) return;
  const handle = await open(path, 'r');
  try {
    const {offset, length} = location;
    const buffer = Buffer.allocUnsafe(length);
    let done = 0;
    while (done < length) {
      const {bytesRead} = await handle.read(buffer, done, length - done, offset + done);
      if (!bytesRead) throw new Error('Incomplete graph entry');
      done += bytesRead;
    }
    const event = JSON.parse(buffer.toString());
    return event.type === 'change' ? event.diff : event.text;
  } finally {
    await handle.close();
  }
}
