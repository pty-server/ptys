export interface OutputLogLimits {
  blockBytes: number;
  maxBlocks: number;
}

interface Block {
  readonly start: number;
  readonly bytes: Uint8Array;
  length: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

const isContinuationByte = (byte: number): boolean => (byte & 0xc0) === 0x80;

export class OutputLog {
  private readonly limits: OutputLogLimits;
  private readonly blocks: Block[] = [];

  constructor(limits: OutputLogLimits) {
    this.limits = limits;
  }

  get start(): number {
    return this.blocks[0]?.start ?? 0;
  }

  get end(): number {
    const last = this.blocks.at(-1);
    return last === undefined ? 0 : last.start + last.length;
  }

  append(text: string): void {
    let remaining = text;
    while (remaining.length > 0) {
      const block = this.blocks.at(-1) ?? this.addBlock();
      const { read, written } = encoder.encodeInto(remaining, block.bytes.subarray(block.length));
      block.length += written;
      if (read === remaining.length) return;
      remaining = remaining.slice(read);
      this.addBlock();
    }
  }

  isCharacterBoundary(offset: number): boolean {
    if (offset === this.end) return true;
    const block = this.blocks.find((candidate) => offset < candidate.start + candidate.length);
    return block !== undefined && offset >= block.start && !isContinuationByte(block.bytes[offset - block.start]);
  }

  read(from: number, maxBytes: number): { text: string; end: number } {
    const parts: Uint8Array[] = [];
    let end = from;
    for (const block of this.blocks) {
      const available = block.start + block.length - end;
      if (available <= 0) continue;
      const offset = end - block.start;
      let length = Math.min(available, maxBytes - (end - from));
      while (length > 0 && length < available && isContinuationByte(block.bytes[offset + length])) length--;
      parts.push(block.bytes.subarray(offset, offset + length));
      end += length;
      if (length < available) break;
    }
    return { text: decoder.decode(Buffer.concat(parts)), end };
  }

  private addBlock(): Block {
    const block: Block = { start: this.end, bytes: new Uint8Array(this.limits.blockBytes), length: 0 };
    this.blocks.push(block);
    if (this.blocks.length > this.limits.maxBlocks) this.blocks.shift();
    return block;
  }
}
