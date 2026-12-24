import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_CARRY_BYTES = 512 * 1024;

/**
 * Incremental tail reader for a single JSONL file.
 * - Reads only the tail on first open (avoids parsing huge histories).
 * - Buffers partial trailing lines until the newline arrives.
 * - Resets cleanly if the file is truncated or replaced.
 */
export class JsonlTail {
  constructor(filePath, { initialBytes = 256 * 1024, maxChunkBytes = 1024 * 1024 } = {}) {
    this.filePath = filePath;
    this.initialBytes = initialBytes;
    this.maxChunkBytes = maxChunkBytes;
    this.offset = 0;
    this.carry = Buffer.alloc(0);
    this.initialized = false;
  }

  read() {
    let st;
    try {
      st = fs.statSync(this.filePath);
    } catch {
      return [];
    }
    if (!st.isFile()) return [];

    let startOffset = this.offset;
    const isColdStart = !this.initialized;
    if (isColdStart) {
      startOffset = Math.max(0, st.size - this.initialBytes);
      this.carry = Buffer.alloc(0);
      this.initialized = true;
    } else if (st.size < this.offset) {
      startOffset = 0;
      this.carry = Buffer.alloc(0);
    }

    if (st.size === startOffset) {
      this.offset = startOffset;
      return [];
    }

    const endOffset = Math.min(st.size, startOffset + this.maxChunkBytes);
    const length = endOffset - startOffset;
    const buf = Buffer.allocUnsafe(length);
    let readBytes = 0;
    const fd = fs.openSync(this.filePath, 'r');
    try {
      readBytes = fs.readSync(fd, buf, 0, length, startOffset);
    } finally {
      fs.closeSync(fd);
    }

    let data = readBytes === length ? buf : buf.subarray(0, readBytes);
    this.offset = startOffset + readBytes;

    // If starting mid-file on cold open, drop the first partial line.
    if (isColdStart && startOffset > 0) {
      const firstNl = data.indexOf(0x0a);
      if (firstNl === -1) {
        return [];
      }
      data = data.subarray(firstNl + 1);
    }

    const combined = this.carry.length > 0 ? Buffer.concat([this.carry, data]) : data;

    const lines = [];
    let idx;
    let pos = 0;
    while ((idx = combined.indexOf(0x0a, pos)) !== -1) {
      lines.push(combined.subarray(pos, idx));
      pos = idx + 1;
    }
    if (pos < combined.length) {
      const rest = combined.subarray(pos);
      this.carry = rest.length <= MAX_CARRY_BYTES ? Buffer.from(rest) : Buffer.alloc(0);
    } else {
      this.carry = Buffer.alloc(0);
    }

    const out = [];
    for (const lineBuf of lines) {
      if (lineBuf.length === 0) continue;
      const text = lineBuf.toString('utf8').trim();
      if (!text) continue;
      try {
        out.push(JSON.parse(text));
      } catch {
        // Ignore malformed lines without breaking the stream.
      }
    }
    return out;
  }
}

function projectsRoots(homeDir = os.homedir()) {
  const roots = [];
  if (process.env.CLAUDE_CONFIG_DIR) {
    roots.push(path.join(process.env.CLAUDE_CONFIG_DIR, 'projects'));
  }
  roots.push(path.join(homeDir, '.claude', 'projects'));
  return roots;
}

function slugifyCwd(cwd) {
  return String(cwd || '').replace(/[^a-zA-Z0-9-]/g, '-');
}

/**
 * Locate <claudeSessionId>.jsonl under Claude's projects directories.
 * Checks fast slug candidates first, then scans one directory level for an exact filename match.
 */
export function findClaudeJsonl(claudeSessionId, cwdHint = null, homeDir = os.homedir()) {
  if (!claudeSessionId) return null;
  const fileName = `${claudeSessionId}.jsonl`;
  const dirs = [];

  for (const root of projectsRoots(homeDir)) {
    if (cwdHint) {
      const direct = path.join(root, slugifyCwd(cwdHint));
      if (!dirs.includes(direct)) dirs.push(direct);
    }
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory() || e.isSymbolicLink()) {
        const full = path.join(root, e.name);
        if (!dirs.includes(full)) dirs.push(full);
      }
    }
  }

  for (const dir of dirs) {
    const candidate = path.join(dir, fileName);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Not here; continue.
    }
  }
  return null;
}
