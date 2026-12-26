export interface OutputPosition {
  after: string;
  bytes: number;
}

interface Piece extends OutputPosition {
  text: string;
}

export class TextSearch {
  private readonly wanted: string;
  private partial: Piece[] = [];

  constructor(wanted: string) {
    this.wanted = wanted;
  }

  get startOfPartialMatch(): OutputPosition | undefined {
    if (this.partial.length === 0) return undefined;
    const [{ after, bytes }] = this.partial;
    return { after, bytes };
  }

  findEnd(after: string, text: string): OutputPosition | undefined {
    if (text === "") return undefined;
    const kept = this.partial.map((piece) => piece.text).join("");
    const searched = kept + text;
    const found = searched.indexOf(this.wanted);
    if (found >= 0) {
      return { after, bytes: Buffer.byteLength(searched.slice(kept.length, found + this.wanted.length)) };
    }
    const pieces = [...this.partial, { after, bytes: 0, text }];
    this.partial = dropCharacters(pieces, searched.length - this.partialLengthAtEnd(searched));
    return undefined;
  }

  private partialLengthAtEnd(searched: string): number {
    for (let length = Math.min(this.wanted.length - 1, searched.length); length > 0; length--) {
      if (searched.endsWith(this.wanted.slice(0, length))) return length;
    }
    return 0;
  }
}

function dropCharacters(pieces: Piece[], count: number): Piece[] {
  let remaining = count;
  for (const [index, { after, bytes, text }] of pieces.entries()) {
    if (remaining < text.length) {
      const first = { after, bytes: bytes + Buffer.byteLength(text.slice(0, remaining)), text: text.slice(remaining) };
      return [first, ...pieces.slice(index + 1)];
    }
    remaining -= text.length;
  }
  return [];
}
