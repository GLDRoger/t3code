// @effect-diagnostics nodeBuiltinImport:off -- preserve the providers' synchronous signing with Node KeyObjects and PEM.
import * as NodeCrypto from "node:crypto";

type SigningKey =
  | { readonly alg: "ES256"; readonly kid: string; readonly key: NodeCrypto.KeyObject }
  | { readonly alg: "RS256"; readonly key: NodeCrypto.KeyObject | string };

export const signJwt = (input: SigningKey, claims: Readonly<Record<string, string | number>>) => {
  const { alg, key } = input;
  const header = alg === "ES256" ? { alg, kid: input.kid } : { alg, typ: "JWT" };
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signingInput = `${encode(header)}.${encode(claims)}`;
  const signingKey = alg === "ES256" ? { key, dsaEncoding: "ieee-p1363" as const } : key;
  const signature = NodeCrypto.sign("sha256", Buffer.from(signingInput), signingKey);
  return `${signingInput}.${signature.toString("base64url")}`;
};
