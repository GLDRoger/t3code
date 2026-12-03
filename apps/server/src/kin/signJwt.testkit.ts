// @effect-diagnostics nodeBuiltinImport:off -- verify provider JWTs with throwaway public keys.
import * as NodeCrypto from "node:crypto";

import { assert } from "@effect/vitest";

export const assertSignedJwt = (
  jwt: string,
  key: NodeCrypto.KeyObject | { key: NodeCrypto.KeyObject; dsaEncoding: "ieee-p1363" },
  expectedHeader: object,
  expectedClaims: object,
) => {
  const [header, claims, signature, extra] = jwt.split(".");
  assert.isUndefined(extra);
  assert.isDefined(header);
  assert.isDefined(claims);
  assert.isDefined(signature);
  if (header === undefined || claims === undefined || signature === undefined) return;

  for (const [part, expected] of [
    [header, expectedHeader],
    [claims, expectedClaims],
  ] as const) {
    assert.deepStrictEqual(JSON.parse(Buffer.from(part, "base64url").toString()), expected);
    assert.strictEqual(part, Buffer.from(JSON.stringify(expected)).toString("base64url"));
  }
  const bytes = Buffer.from(signature, "base64url");
  assert.strictEqual(signature, bytes.toString("base64url"));
  assert.isTrue(NodeCrypto.verify("sha256", Buffer.from(`${header}.${claims}`), key, bytes));
};
