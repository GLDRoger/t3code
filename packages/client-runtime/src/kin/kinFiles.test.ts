// @effect-diagnostics globalDate:off - Fixtures read times relative to a fixed local date.
import { KinAgentId, KinChatError, KinPersonId, type KinFileItem } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  KIN_FILES_MAX_BYTES,
  kinFileActions,
  kinFileRow,
  kinFilesChangedText,
  kinFilesCrumbs,
  kinFilesEmptyTrashDetail,
  kinFilesNameTaken,
  kinFilesPickerProblem,
  kinFilesRefusal,
  kinFilesSorted,
  kinFilesSwitch,
  kinFilesUploadRefused,
  kinFilesWiderText,
} from "./kinFiles.ts";

const maya = KinPersonId.make("p-maya");
const me = KinPersonId.make("p-me");
const names = {
  people: new Map([[maya, "Maya Rossi"]]),
  agents: new Map([[KinAgentId.make("a-fin"), "Finance"]]),
  me,
};
const now = new Date(2026, 11, 5, 15, 0);
const item = (patch: Partial<KinFileItem>): KinFileItem => ({
  id: "F-2",
  kind: "file",
  name: "Brief.txt",
  parentId: "F-1",
  audience: "team",
  changedAt: new Date(2026, 11, 5, 14, 2).toISOString(),
  changedBy: { _tag: "person", personId: maya },
  ...patch,
});

describe("kinFilesSwitch", () => {
  it("reads Files as on once the host answers, off only when it lacks the call", () => {
    expect(kinFilesSwitch(AsyncResult.initial())).toBe("unknown");
    expect(kinFilesSwitch(AsyncResult.success({}))).toBe("on");
    expect(
      kinFilesSwitch(AsyncResult.failure(Cause.die("Unknown request tag: kin.files.list"))),
    ).toBe("off");
    // A refusal or an outage still comes from a host that has Files.
    expect(
      kinFilesSwitch(
        AsyncResult.failure(Cause.fail(new KinChatError({ reason: "unavailable", message: "x" }))),
      ),
    ).toBe("on");
  });
});

describe("kinFileRow", () => {
  it("says what a row is, who changed it and when, in a person's words", () => {
    const row = kinFileRow(
      item({ bytes: 3_500_000, mimeType: "application/pdf", name: "Price list.pdf" }),
      names,
      now,
    );
    expect(row).toMatchObject({ icon: "pdf", kind: "PDF", size: "3.3 MB", trashed: null });
    expect(row.changed).toMatch(/^Maya Rossi · today /);
    expect(
      kinFileRow(item({ changedBy: { _tag: "person", personId: me } }), names, now).changed,
    ).toMatch(/^You · /);
    expect(kinFileRow(item({ kind: "folder", bytes: 10 }), names, now)).toMatchObject({
      kind: "Folder",
      size: "",
    });
    expect(kinFileRow(item({ doc: { key: "D-1" as never } }), names, now).icon).toBe("doc");
    expect(kinFileRow(item({ changedBy: { _tag: "system" } }), names, now).changed).toMatch(
      /^Avalon Flow/,
    );
  });

  it("says who put it in Trash and how long it stays", () => {
    const trashed = (daysLeft: number) =>
      kinFileRow(
        item({
          trashed: {
            at: now.toISOString(),
            by: { _tag: "agent", agentId: KinAgentId.make("a-fin") },
            daysLeft,
          },
        }),
        names,
        now,
      ).trashed;
    expect(trashed(12)).toBe("Moved to Trash by Finance · 12 days left");
    expect(trashed(1)).toBe("Moved to Trash by Finance · 1 day left");
    expect(trashed(0)).toBe("Moved to Trash by Finance · deleted today");
  });
});

describe("kinFileActions", () => {
  it("offers documents no rename or Trash here, with the reason, and Trash only Restore", () => {
    const offered = (patch: Partial<KinFileItem>) =>
      kinFileActions(item(patch)).map(({ action, off }) =>
        off === null ? action : `${action}:off`,
      );
    expect(offered({})).toEqual(["open", "rename", "move", "copy", "trash"]);
    expect(offered({ doc: { key: "D-1" as never } })).toEqual([
      "open",
      "rename:off",
      "move",
      "copy",
      "trash:off",
    ]);
    expect(offered({ trashed: { at: "", by: { _tag: "system" }, daysLeft: 3 } })).toEqual([
      "restore",
    ]);
    expect(offered({ parentId: null })).toEqual(["open"]);
  });
});

describe("the folder view", () => {
  it("lists folders first, then names as a person sorts them", () => {
    const sorted = kinFilesSorted([
      item({ id: "F-3", name: "File 10.txt" }),
      item({ id: "F-4", name: "zeta", kind: "folder" }),
      item({ id: "F-5", name: "file 2.txt" }),
      item({ id: "F-6", name: "Alpha", kind: "folder" }),
    ]);
    expect(sorted.map((one) => one.name)).toEqual(["Alpha", "zeta", "file 2.txt", "File 10.txt"]);
  });

  it("names the top of the tree Files and walks down to the open folder", () => {
    expect(
      kinFilesCrumbs({
        path: [
          { id: "F-1", name: "" },
          { id: "F-2", name: "Clients" },
        ],
        folder: item({ id: "F-3", kind: "folder", name: "Harbourline" }),
      }).map((crumb) => [crumb.name, crumb.top]),
    ).toEqual([
      ["Files", true],
      ["Clients", false],
      ["Harbourline", false],
    ]);
  });
});

describe("changes and refusals", () => {
  it("says where a restore put an item whose folder is gone", () => {
    const restored = {
      items: [item({ name: "Brief.txt" })],
      placed: [{ id: "F-2", folder: { id: "F-1", name: "" }, elsewhere: true }],
    };
    expect(kinFilesChangedText("restore", restored, null)).toBe(
      "Restored Brief.txt to Files, as its old folder is gone",
    );
    expect(kinFilesChangedText("move", { items: [item({}), item({ id: "F-9" })] }, "Clients")).toBe(
      "Moved 2 items to Clients",
    );
  });

  it("passes on the host's own words, and a plain sentence for machine text", () => {
    const refusal = (message: string) =>
      kinFilesRefusal(
        new KinChatError({ reason: "invalid_state", message }),
        "That didn't change.",
      );
    expect(refusal("A name can't hold / or \\.")).toBe("A name can't hold / or \\.");
    expect(refusal("EEXIST: rename_failed")).toBe("That didn't change. Check the details.");
  });

  it("names a clash with a name already in the folder, but not the item itself", () => {
    const siblings = [item({ id: "F-2", name: "Brief.txt" }), item({ id: "F-3", name: "Plan.md" })];
    expect(kinFilesNameTaken(siblings, " Plan.md ", null)).toBe(
      "There's already something called Plan.md in this folder.",
    );
    expect(kinFilesNameTaken(siblings, "Brief.txt", "F-2")).toBeNull();
    expect(kinFilesNameTaken(siblings, "plan.md", null)).toBeNull();
  });

  it("refuses a move into the item itself or where it already is; a copy may stay", () => {
    const folder = item({ id: "F-5", kind: "folder", parentId: "F-1" });
    const path = [{ id: "F-1", name: "" }];
    expect(
      kinFilesPickerProblem(
        [folder],
        { id: "F-6", path: [...path, { id: "F-5", name: "x" }] },
        false,
      ),
    ).toBe("A folder can't go inside itself.");
    expect(kinFilesPickerProblem([folder], { id: "F-1", path: [] }, false)).toBe(
      "It's already here.",
    );
    expect(kinFilesPickerProblem([folder], { id: "F-1", path: [] }, true)).toBeNull();
  });

  it("refuses an upload too large for the upload path, or empty, before it leaves the device", () => {
    expect(kinFilesUploadRefused([{ name: "a.txt", size: 10 }])).toBeNull();
    expect(kinFilesUploadRefused([{ name: "Film.mov", size: KIN_FILES_MAX_BYTES + 1 }])).toBe(
      "Film.mov is larger than 50 MB, so nothing was uploaded.",
    );
    expect(kinFilesUploadRefused([{ name: "Empty.txt", size: 0 }])).toBe(
      "Empty.txt is empty, so nothing was uploaded.",
    );
  });

  it("names who would gain sight, and what Empty Trash deletes", () => {
    const people = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ name: `P${index + 1}` }));
    expect(kinFilesWiderText(people(1))).toBe("P1 would be able to open it there.");
    expect(kinFilesWiderText(people(3))).toBe("P1, P2 and P3 would be able to open it there.");
    expect(kinFilesWiderText(people(5))).toBe(
      "P1, P2 and 3 others would be able to open it there.",
    );
    expect(kinFilesEmptyTrashDetail(["a.txt"])).toBe(
      "a.txt will be deleted for good. This can't be undone.",
    );
    expect(kinFilesEmptyTrashDetail(["a", "b", "c", "d", "e"])).toBe(
      "a, b, c and 2 more items will be deleted for good. This can't be undone.",
    );
  });
});
