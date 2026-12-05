import { sha256Hex } from "../shortHash.ts";

export const mailRuleContentHash = (matchJson: string, what: string) => sha256Hex(matchJson + what);
