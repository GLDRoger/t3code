// @effect-diagnostics-next-line nodeBuiltinImport:off -- a pure, synchronous id hash; Digest would add a service.
import * as NodeCrypto from "node:crypto";

export const shortHash = (text: string, length: number) =>
  NodeCrypto.createHash("sha256").update(text).digest("hex").slice(0, length);
