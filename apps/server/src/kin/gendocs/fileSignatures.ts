const PDF = new TextEncoder().encode("%PDF-");

export const hasPdfSignature = (bytes: Uint8Array) =>
  PDF.every((byte, index) => bytes[index] === byte);
