// @effect-diagnostics nodeBuiltinImport:off -- exclusive name creation measures the filesystem's own comparison.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { TEMP_PREFIX } from "./names.ts";

export const probeNames = async (root: string) => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(root, `${TEMP_PREFIX}name-probe-`));
  const made: string[] = [];
  const create = async (name: string) => {
    const path = NodePath.join(dir, name);
    try {
      await NodeFSP.writeFile(path, "", { flag: "wx", mode: 0o600 });
      made.push(path);
      return true;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw cause;
    }
  };
  const aliases = async (left: string, right: string) => {
    await create(left);
    return !(await create(right));
  };
  try {
    return {
      foldsCase: await aliases("Case", "case"),
      foldsUnicodeForm: await aliases("Café", "Cafe\u0301"),
      foldsSharpS: await aliases("Straße", "STRASSE"),
    };
  } finally {
    for (const path of made) await NodeFSP.unlink(path);
    await NodeFSP.rmdir(dir);
  }
};
