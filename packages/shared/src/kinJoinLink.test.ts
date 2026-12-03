import { expect, it } from "vite-plus/test";

import {
  buildKinJoinAppLink,
  inspectKinJoinLink,
  readKinJoinLink,
  resolveKinInviteTarget,
} from "./kinJoinLink.ts";
import { resolveRemotePairingTarget } from "./remote.ts";

it("reads a teammate's invite link as an invite, never as a pairing code", () => {
  expect(resolveKinInviteTarget("https://remote.example.com/kin/invite#org.invite.secret")).toEqual(
    {
      credential: "org.invite.secret",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    },
  );
  const pairingUrl = "https://remote.example.com/kin/invite#token=pairing-token";
  expect(resolveKinInviteTarget(pairingUrl)).toBeNull();
  expect(
    resolveRemotePairingTarget({
      pairingUrl,
    }),
  ).toMatchObject({ credential: "pairing-token" });
});

it("finds a teammate's join link however it arrives, and nothing else", () => {
  const link = "https://kin.example.com/kin/invite#org.invite.secret";
  expect(readKinJoinLink(link)).toBe(link);
  expect(readKinJoinLink(`  Hi Maya, join here: ${link}. See you there!\n`)).toBe(link);
  expect(readKinJoinLink(`<${link}>`)).toBe(link);
  // What the invite page hands the phone app, on the scheme the host names.
  expect(buildKinJoinAppLink("kin", link)).toBe(`kin://kin/join?link=${encodeURIComponent(link)}`);
  expect(buildKinJoinAppLink("kin-dev", link)).toMatch(/^kin-dev:\/\/kin\/join\?link=/);
  // This build reads its own app channels' schemes; a branded build reads its own instead.
  expect(readKinJoinLink(buildKinJoinAppLink("t3code", link))).toBe(link);
  expect(readKinJoinLink(buildKinJoinAppLink("t3code-dev", link))).toBe(link);
  expect(readKinJoinLink(buildKinJoinAppLink("kin", link))).toBeNull();

  expect(readKinJoinLink("")).toBeNull();
  expect(readKinJoinLink("kin.example.com")).toBeNull();
  expect(readKinJoinLink("https://kin.example.com/kin/invite")).toBeNull();
  expect(readKinJoinLink("https://kin.example.com/kin/invite#token=pairing-token")).toBeNull();
  expect(readKinJoinLink("https://kin.example.com/pair#token=pairing-token")).toBeNull();
  expect(readKinJoinLink("t3code://pair?pairingUrl=https%3A%2F%2Fkin.example.com")).toBeNull();
  expect(readKinJoinLink(`t3code://kin/other?link=${encodeURIComponent(link)}`)).toBeNull();
  expect(readKinJoinLink("javascript://kin.example.com/kin/invite#org.invite.secret")).toBeNull();
});

it.each([
  ["userinfo before another host", "https://team.example@evil.example/kin/invite#s1"],
  ["look-alike host with encoded userinfo", "https://te%61m.example@evil.example/kin/invite#s1"],
  ["empty userinfo", "https://@team.example/kin/invite#s1"],
  [
    "two different links",
    "Old: https://evil.example/kin/invite#s2 New: https://team.example/kin/invite#s1",
  ],
  ["the same link twice", "https://team.example/kin/invite#s1 https://team.example/kin/invite#s1"],
  ["a join link and a web link", "https://team.example/kin/invite#s1 https://team.example/"],
  ["query", "https://team.example/kin/invite?next=x#s1"],
  ["empty query", "https://team.example/kin/invite?#s1"],
  ["a normalized path", "https://team.example/other/../kin/invite#s1"],
  ["a fragment with another parameter", "https://team.example/kin/invite#s1&next=x"],
  ["public HTTP", "http://203.0.113.7/kin/invite#s1"],
  [
    "wrapper with extra fields",
    buildKinJoinAppLink("t3code", "https://team.example/kin/invite#s1") + "&next=x",
  ],
  [
    "nested wrapper",
    buildKinJoinAppLink(
      "t3code",
      buildKinJoinAppLink("t3code", "https://team.example/kin/invite#s1"),
    ),
  ],
  [
    "text in wrapper",
    buildKinJoinAppLink("t3code", "Join here: https://team.example/kin/invite#s1"),
  ],
])("refuses %s", (_case, text) => {
  expect(readKinJoinLink(text)).toBeNull();
});

it.each([
  ["https://team.example/kin/invite#s1 https://elsewhere.example/", "Ambiguous"],
  ["https://team.example/kin/invite#s1,https://elsewhere.example/", "Ambiguous"],
  ["ftp://elsewhere.example/file https://team.example/kin/invite#s1", "Ambiguous"],
  ["http://team.example/kin/invite#s1", "Insecure"],
  ["http://localhost.example.com/kin/invite#s1", "Insecure"],
  ["http://10.0.0.1.example.com/kin/invite#s1", "Insecure"],
  ["http://team.ts.net.example.com/kin/invite#s1", "Insecure"],
  ["http://[2606:4700::1111]/kin/invite#s1", "Insecure"],
  ["http://127.0.0.1@example.com/kin/invite#s1", "Invalid"],
  ["https://team.example@elsewhere.example/kin/invite#s1", "Invalid"],
])("reports why %s cannot be used", (text, tag) => {
  expect(inspectKinJoinLink(text)._tag).toBe(tag);
  expect(resolveKinInviteTarget(text)).toBeNull();
});

it.each([
  ["loopback name", "localhost:3773"],
  ["loopback IPv4", "127.0.0.1:3773"],
  ["loopback IPv6", "[::1]:3773"],
  ["private IPv4 (10/8)", "10.0.0.1"],
  ["private IPv4 (172.16/12)", "172.16.0.1"],
  ["private IPv4 (192.168/16)", "192.168.1.20:3773"],
  ["IPv6 unique local", "[fd12::b]"],
  ["IPv4 link-local", "169.254.1.5"],
  ["IPv6 link-local", "[fe80::1234]"],
  ["Tailscale IPv4", "100.64.0.1"],
  ["Tailscale IPv6", "[fd7a:115c:a1e0::1]"],
  ["Tailscale MagicDNS", "avalon.team.ts.net"],
  ["mDNS name", "avalon.local"],
  ["bare hostname", "avalon"],
])("accepts HTTP on %s", (_case, host) => {
  const link = `http://${host}/kin/invite#s1`;
  expect(readKinJoinLink(link)).toBe(link);
  expect(inspectKinJoinLink(link, { exact: true })._tag).toBe("Link");
  expect(readKinJoinLink(buildKinJoinAppLink("t3code-dev", link))).toBe(link);
  expect(resolveKinInviteTarget(link)).toEqual({
    credential: "s1",
    httpBaseUrl: `http://${host}/`,
    wsBaseUrl: `ws://${host}/`,
  });
});
