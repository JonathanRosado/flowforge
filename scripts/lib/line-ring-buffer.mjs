// Ring buffer capturing the last N lines of streamed bytes.
// - handles chunk boundaries that split a line
// - caps per-line size at maxLineBytes (truncates rather than growing unboundedly)
// - maxLines kept complete; the partial tail is carried separately
// No npm deps; stdlib only.

export class LineRingBuffer {
  constructor({ maxLines = 80, maxLineBytes = 4096 } = {}) {
    if (!Number.isInteger(maxLines) || maxLines <= 0) {
      throw new Error("LineRingBuffer: maxLines must be a positive integer");
    }
    if (!Number.isInteger(maxLineBytes) || maxLineBytes <= 0) {
      throw new Error("LineRingBuffer: maxLineBytes must be a positive integer");
    }
    this.maxLines = maxLines;
    this.maxLineBytes = maxLineBytes;
    this.lines = []; // ring of complete lines (up to maxLines)
    this.partial = ""; // accumulates bytes for the in-progress line
    this.partialBytes = 0;
    this.partialTruncated = false;
  }

  push(chunk) {
    const s = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    let start = 0;
    for (let i = 0; i < s.length; i++) {
      if (s.charCodeAt(i) === 10) {
        // \n
        this._absorbIntoPartial(s.slice(start, i));
        this._commitPartial();
        start = i + 1;
      }
    }
    if (start < s.length) {
      this._absorbIntoPartial(s.slice(start));
    }
  }

  _absorbIntoPartial(piece) {
    if (piece.length === 0) return;
    // Strip trailing \r so CRLF streams look right.
    if (piece.endsWith("\r")) piece = piece.slice(0, -1);
    if (this.partialTruncated) return; // already at cap
    const remaining = this.maxLineBytes - this.partialBytes;
    if (remaining <= 0) {
      this.partialTruncated = true;
      return;
    }
    if (piece.length >= remaining) {
      this.partial += piece.slice(0, remaining);
      this.partialBytes = this.maxLineBytes;
      this.partialTruncated = true;
    } else {
      this.partial += piece;
      this.partialBytes += piece.length;
    }
  }

  _commitPartial() {
    const line = this.partialTruncated ? this.partial + "…[truncated]" : this.partial;
    this.lines.push(line);
    if (this.lines.length > this.maxLines) {
      this.lines.splice(0, this.lines.length - this.maxLines);
    }
    this.partial = "";
    this.partialBytes = 0;
    this.partialTruncated = false;
  }

  // Commit any pending partial line (call on EOF).
  flush() {
    if (this.partial.length > 0 || this.partialTruncated) {
      this._commitPartial();
    }
  }

  getLines() {
    if (this.partial.length > 0 || this.partialTruncated) {
      const partialLine = this.partialTruncated
        ? this.partial + "…[truncated]"
        : this.partial;
      return [...this.lines, partialLine];
    }
    return [...this.lines];
  }

  getText() {
    return this.getLines().join("\n");
  }
}
