import { describe, expect, it, vi } from "vite-plus/test";

import {
  parsePairingUrlFields,
  parseRemotePairingFields,
} from "../components/settings/ConnectionsSettings.logic";
import { m } from "../i18n/messages";
import { readPastedKinJoin } from "./kinPastedJoinLink";

const pairingUrl = "https://team.example.test/kin/invite#org.invite.secret";

describe("a join link pasted into Add environment", () => {
  it("keeps a pasted teammate invite intact for redemption instead of requiring a pairing code", () => {
    expect(readPastedKinJoin(`Join here: <${pairingUrl}>`, m, () => true)).toEqual({
      host: pairingUrl,
      pairingCode: "",
      pairingUrl,
      newEnvironmentOnly: true,
    });
    vi.stubGlobal("window", { location: { origin: "https://app.example.test" } });
    try {
      // A malformed join link carrying a token is not split into a host and a device code.
      const malformed =
        "https://team.example.test/kin/invite?token=pairing-token#org.invite.secret";
      expect(parsePairingUrlFields(malformed)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("hands a pasted join link to the connect input with its link and new-only guard", async () => {
    vi.stubEnv("VITE_KIN_WEB_ONLY", "1");
    const href = "https://app.example.test/settings/connections";
    vi.stubGlobal("window", { location: { origin: "https://app.example.test", href } });
    vi.resetModules();
    try {
      const logic = await import("../components/settings/ConnectionsSettings.logic");
      const parsed = logic.parseRemotePairingFields({
        host: `Join here: <${pairingUrl}>`,
        pairingCode: "",
      });
      // The dialog spreads the parsed fields into the connect input, as here.
      expect({ ...parsed, expectedEnvironmentId: "environment-team" }).toMatchObject({
        pairingUrl,
        newEnvironmentOnly: true,
        expectedEnvironmentId: "environment-team",
      });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("refuses a join link when the client cannot keep it out of coding screens", () => {
    expect(() => parseRemotePairingFields({ host: pairingUrl, pairingCode: "" })).toThrow(
      "Open your team's join link in your browser instead.",
    );
  });
});
