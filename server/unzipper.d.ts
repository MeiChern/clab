declare module 'unzipper' {
  import type { Readable } from 'node:stream';
  export const Open: {
    buffer(input: Buffer): Promise<{ files: Array<{
      path: string;
      uncompressedSize: number;
      stream(): Readable;
    }> }>;
  };
}

declare module '@xmldom/xmldom/lib/index.js' {
  export interface XmlNode {
    textContent: string | null;
    attributes: ArrayLike<{ localName: string; prefix: string | null; value: string }>;
    getAttribute(name: string): string | null;
    getElementsByTagNameNS(namespace: string, localName: string): ArrayLike<XmlNode>;
  }
  export class DOMParser {
    constructor(options?: { errorHandler: { warning(): void; error(): void; fatalError(): never } });
    parseFromString(source: string, mime: 'application/xml'): XmlNode;
  }
}
