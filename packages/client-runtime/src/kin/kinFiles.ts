// @effect-diagnostics globalDate:off - Pure view helpers format host times for React render, outside an Effect runtime.
/**
 * Files, one model for web and phone: what a row says, what a person may do with an item, and how
 * a change or a refusal reads. The host decides everything; this only words what it answered.
 */

import {
  kinWhenFormat,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type KinFileBy,
  type KinFileItem,
  type KinFilesChanged,
  type KinFilesListResult,
  type KinFileStep,
} from "@t3tools/contracts";
import { mFallback, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import { AsyncResult } from "effect/reactivity";

import { kinFailure } from "./kinAnswers.ts";
import { kinDaysBetween } from "./kinDays.ts";
import { kinHostLacksCall } from "./kinHost.ts";
import { kinWorkName, type KinWhoNames } from "./kinWork.ts";

export const KIN_FILES = {
  title: msg("Files"),
  top: msg("Files"),
  trash: msg("Trash"),
  search: msg("Search files by name"),
  searchNothing: msg("No files match that name."),
  searchFailed: msg("Couldn't search Files."),
  upload: msg("Upload"),
  newFolder: msg("New folder"),
  newFolderName: msg("Folder name"),
  make: msg("Make folder"),
  open: msg({ context: "verb, opens a file or folder" })`Open`,
  openInDocs: msg("Open in Docs"),
  download: msg("Download"),
  rename: msg("Rename"),
  renameTitle: msg("Rename"),
  renameSave: msg("Rename"),
  move: msg("Move to…"),
  moveHere: msg("Move here"),
  copy: msg("Make a copy"),
  copyHere: msg("Copy here"),
  toTrash: msg("Move to Trash"),
  restore: msg("Restore"),
  emptyTrash: msg("Empty Trash"),
  emptyTrashConfirm: msg("Delete for good"),
  cancel: msg("Cancel"),
  undo: msg("Undo"),
  emptyFolder: msg("This folder is empty"),
  emptyFolderDetail: msg("Upload files or drop them here, or make a folder."),
  emptyFolderReadOnly: msg("Nothing here yet."),
  emptyTrashView: msg("Trash is empty"),
  emptyTrashViewDetail: msg(
    "What you move to Trash stays here for 30 days, then it's deleted for good.",
  ),
  trashKept: msg("Items in Trash are deleted for good after 30 days."),
  loadFailed: msg("Couldn't open this folder"),
  trashLoadFailed: msg("Couldn't open Trash"),
  changeFailed: msg("That didn't change."),
  openFailed: msg("Couldn't open that file."),
  uploadFailed: msg("Couldn't upload that file."),
  dropHere: msg("Drop to upload here"),
  uploading: msg("Uploading…"),
  folder: msg("Folder"),
  doc: msg("Document"),
  pdf: msg("PDF"),
  image: msg("Image"),
  file: msg("File"),
  name: msg("Name"),
  kind: msg("Kind"),
  size: msg("Size"),
  changed: msg("Changed"),
  ownersOnly: msg("Owners only"),
  fromOutside: msg("From outside"),
  docInDocs: msg("Rename it or delete it in Docs."),
  pickerTitle: msg("Move to"),
  pickerCopyTitle: msg("Copy to"),
  pickerEmpty: msg("No folders in here."),
  pickerSame: msg("It's already here."),
  pickerInside: msg("A folder can't go inside itself."),
  pickerUp: msg("Up one folder"),
  widerTitle: msg("More people would see this"),
  widen: msg("Let them see it"),
  keepNarrow: msg("Keep it owners only"),
  off: {
    title: msg("Files isn't on here"),
    detail: msg("This Avalon Flow server doesn't have Files switched on."),
  },
  avalon: msg("Avalon Flow"),
  you: msg("You"),
} as const;

/** The ⋯ button on a row, named for its item. */
export const kinFileMoreLabel = (name: string, resolve: M = mFallback) =>
  resolve(msg`More actions for ${{ name }}`);

/** The upload path's limit for one file; larger ones are refused before they leave the device. */
export const KIN_FILES_MAX_BYTES = PROVIDER_SEND_TURN_MAX_FILE_BYTES;

/**
 * Whether this host serves Files: its switch is the host's own, so the only sign is that a read
 * answers (`on`) or that the host lacks the call (`off`). Anything else isn't known yet.
 */
export function kinFilesSwitch(
  result: AsyncResult.AsyncResult<unknown, unknown>,
): "on" | "off" | "unknown" {
  if (AsyncResult.isSuccess(result)) return "on";
  if (AsyncResult.isFailure(result)) return kinHostLacksCall(result.cause) ? "off" : "on";
  return "unknown";
}

export type KinFileIcon = "folder" | "doc" | "pdf" | "image" | "file";

function kinFileIcon(item: Pick<KinFileItem, "kind" | "doc" | "mimeType" | "name">) {
  if (item.kind === "folder") return "folder" satisfies KinFileIcon;
  if (item.doc !== undefined) return "doc" satisfies KinFileIcon;
  const type = item.mimeType?.toLowerCase() ?? "";
  if (type === "application/pdf" || /\.pdf$/i.test(item.name)) return "pdf" satisfies KinFileIcon;
  if (type.startsWith("image/")) return "image" satisfies KinFileIcon;
  return "file" satisfies KinFileIcon;
}

const KIND_WORDS = {
  folder: KIN_FILES.folder,
  doc: KIN_FILES.doc,
  pdf: KIN_FILES.pdf,
  image: KIN_FILES.image,
  file: KIN_FILES.file,
} as const;

/** "12 KB", "3.4 MB": what a person reads, base 1024 as file managers show it. */
function kinFileSize(bytes: number | undefined, resolve: M = mFallback): string {
  if (bytes === undefined) return "";
  if (bytes < 1024) return resolve(msg`${{ bytes }} B`);
  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const size = value < 10 ? value.toFixed(1).replace(/\.0$/, "") : Math.round(value).toString();
  return resolve(msg`${{ size }} ${{ unit: units[unit]! }}`);
}

/** Who made a change, as every Kin screen names them; Kin itself is "Avalon Flow". */
function kinFileByName(by: KinFileBy, names: KinWhoNames, resolve: M = mFallback) {
  if (by._tag === "system") return resolve(KIN_FILES.avalon);
  if (by._tag === "agent")
    return kinWorkName({ _tag: "agent", agentId: by.agentId }, names, resolve(KIN_FILES.you));
  return kinWorkName({ _tag: "person", personId: by.personId }, names, resolve(KIN_FILES.you));
}

const clockFormat = kinWhenFormat("time");
const dayFormat = kinWhenFormat("date");
const dayYearFormat = kinWhenFormat("dateYear");

/** "today 14:02", "yesterday 09:10", "12 Nov", or "12 Nov 2025" for another year. */
function kinFileWhen(at: string, now: Date, resolve: M = mFallback): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  const days = kinDaysBetween(now, date);
  const time = clockFormat.format(date);
  if (days === 0) return resolve(msg`today ${{ time }}`);
  if (days === -1) return resolve(msg`yesterday ${{ time }}`);
  return date.getFullYear() === now.getFullYear()
    ? dayFormat.format(date)
    : dayYearFormat.format(date);
}

export interface KinFileRowView {
  readonly id: KinFileItem["id"];
  readonly name: string;
  readonly icon: KinFileIcon;
  readonly kind: string;
  readonly size: string;
  /** "Maya · today 14:02". */
  readonly changed: string;
  /** In Trash: "Moved to Trash by Maya · 12 days left". */
  readonly trashed: string | null;
  readonly ownersOnly: boolean;
  readonly untrusted: boolean;
  readonly accessibilityLabel: string;
}

export function kinFileRow(
  item: KinFileItem,
  names: KinWhoNames,
  now: Date,
  resolve: M = mFallback,
): KinFileRowView {
  const icon = kinFileIcon(item);
  const kind = resolve(KIND_WORDS[icon]);
  const who = kinFileByName(item.changedBy, names, resolve);
  const when = kinFileWhen(item.changedAt, now, resolve);
  const changed = when === "" ? who : resolve(msg`${{ who }} · ${{ when }}`);
  const trashed =
    item.trashed === undefined ? null : kinFileTrashLine(item.trashed, names, resolve);
  const size = item.kind === "folder" ? "" : kinFileSize(item.bytes, resolve);
  return {
    id: item.id,
    name: item.name,
    icon,
    kind,
    size,
    changed,
    trashed,
    ownersOnly: item.narrower === true,
    untrusted: item.untrusted === true,
    accessibilityLabel: [item.name, kind, size, trashed ?? changed]
      .filter((one) => one !== "")
      .join(", "),
  };
}

function kinFileTrashLine(
  trashed: NonNullable<KinFileItem["trashed"]>,
  names: KinWhoNames,
  resolve: M = mFallback,
) {
  const who = kinFileByName(trashed.by, names, resolve);
  const days = trashed.daysLeft;
  return resolve(
    msg`${plural(
      { days },
      {
        "=0": part`Moved to Trash by ${{ who }} · deleted today`,
        one: part`Moved to Trash by ${{ who }} · ${{ days }} day left`,
        other: part`Moved to Trash by ${{ who }} · ${{ days }} days left`,
      },
    )}`,
  );
}

/** Folders first, then by name as a person sorts them ("File 2" before "File 10"). */
export function kinFilesSorted(items: ReadonlyArray<KinFileItem>): ReadonlyArray<KinFileItem> {
  return [...items].sort(
    (a, b) =>
      Number(a.kind === "file") - Number(b.kind === "file") ||
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }),
  );
}

/** The path a person can walk back up: the top first, then each folder down to the open one. */
export function kinFilesCrumbs(
  result: Pick<KinFilesListResult, "folder" | "path">,
  resolve: M = mFallback,
): ReadonlyArray<KinFileStep & { readonly top: boolean }> {
  const steps = [...result.path];
  if (result.folder !== undefined) steps.push({ id: result.folder.id, name: result.folder.name });
  return steps.map((step, index) => ({
    id: step.id,
    name: index === 0 && step.name === "" ? resolve(KIN_FILES.top) : step.name,
    top: index === 0,
  }));
}

export type KinFileAction = "open" | "rename" | "move" | "copy" | "trash" | "restore";

/**
 * What a person is offered on one item. Avalon Flow documents are renamed and deleted in Docs
 * (the host refuses it here), so those two are shown off with the reason; Trash offers Restore.
 */
export function kinFileActions(
  item: Pick<KinFileItem, "doc" | "trashed" | "parentId">,
  resolve: M = mFallback,
): ReadonlyArray<{ readonly action: KinFileAction; readonly off: string | null }> {
  if (item.trashed !== undefined)
    return [
      { action: "restore", off: item.doc === undefined ? null : resolve(KIN_FILES.docInDocs) },
    ];
  if (item.parentId === null) return [{ action: "open", off: null }];
  const inDocs = item.doc === undefined ? null : resolve(KIN_FILES.docInDocs);
  return [
    { action: "open", off: null },
    { action: "rename", off: inDocs },
    { action: "move", off: null },
    { action: "copy", off: null },
    { action: "trash", off: inDocs },
  ];
}

export type KinFileChangeKind =
  | "upload"
  | "makeFolder"
  | "rename"
  | "move"
  | "copy"
  | "trash"
  | "restore"
  | "undo";

/** What one change did, said as the toast that offers its Undo. */
export function kinFilesChangedText(
  kind: KinFileChangeKind,
  changed: Pick<KinFilesChanged, "items" | "placed">,
  to: string | null,
  resolve: M = mFallback,
): string {
  const count = changed.items.length;
  const name = changed.items[0]?.name ?? "";
  const one = count === 1;
  switch (kind) {
    case "upload":
      return one ? resolve(msg`Uploaded ${{ name }}`) : resolve(msg`Uploaded ${{ count }} files`);
    case "makeFolder":
      return resolve(msg`Made the folder ${{ name }}`);
    case "rename":
      return resolve(msg`Renamed to ${{ name }}`);
    case "move":
      return one
        ? resolve(msg`Moved ${{ name }} to ${{ folder: to ?? "" }}`)
        : resolve(msg`Moved ${{ count }} items to ${{ folder: to ?? "" }}`);
    case "copy":
      return one
        ? resolve(msg`Copied ${{ name }} to ${{ folder: to ?? "" }}`)
        : resolve(msg`Copied ${{ count }} items to ${{ folder: to ?? "" }}`);
    case "trash":
      return one
        ? resolve(msg`Moved ${{ name }} to Trash`)
        : resolve(msg`Moved ${{ count }} items to Trash`);
    case "restore": {
      const placed = changed.placed?.[0];
      if (!one || placed === undefined) return resolve(msg`Restored ${{ count }} items`);
      const folder = placed.folder.name === "" ? resolve(KIN_FILES.top) : placed.folder.name;
      if (placed.elsewhere)
        return resolve(msg`Restored ${{ name }} to ${{ folder }}, as its old folder is gone`);
      return resolve(msg`Restored ${{ name }} to ${{ folder }}`);
    }
    case "undo":
      return resolve(msg("Undone"));
  }
}

/** The host's refusal in its own words when they are for a person, else a plain sentence. */
export function kinFilesRefusal(cause: unknown, what: string) {
  return kinFailure(cause, what).text;
}

/** Who would gain sight of an item moved or copied into a wider folder. */
export function kinFilesWiderText(
  gains: ReadonlyArray<{ readonly name: string }>,
  resolve: M = mFallback,
): string {
  const names = gains.map((gain) => gain.name);
  const count = names.length;
  if (count === 0) return resolve(msg("More people would be able to open it there."));
  if (count === 1) return resolve(msg`${{ name: names[0]! }} would be able to open it there.`);
  if (count <= 3)
    return resolve(
      msg`${{ names: names.slice(0, -1).join(", ") }} and ${{ last: names.at(-1)! }} would be able to open it there.`,
    );
  return resolve(
    msg`${{ names: names.slice(0, 2).join(", ") }} and ${{ more: count - 2 }} others would be able to open it there.`,
  );
}

/** Empty Trash's confirm: it names exactly what goes. */
export function kinFilesEmptyTrashTitle(count: number, resolve: M = mFallback): string {
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`Delete ${{ count }} item in Trash for good?`,
        other: part`Delete ${{ count }} items in Trash for good?`,
      },
    )}`,
  );
}

/** What Empty Trash deletes, by name: the first few, then how many more. */
export function kinFilesEmptyTrashDetail(
  names: ReadonlyArray<string>,
  resolve: M = mFallback,
): string {
  const shown = names.slice(0, 3).join(", ");
  const more = names.length - 3;
  return more > 0
    ? resolve(
        msg`${{ shown }} and ${plural({ more }, { one: part`${{ more }} more item`, other: part`${{ more }} more items` })} will be deleted for good. This can't be undone.`,
      )
    : resolve(msg`${{ shown }} will be deleted for good. This can't be undone.`);
}

export function kinFilesEmptied(removed: number, resolve: M = mFallback): string {
  return resolve(
    msg`${plural(
      { removed },
      {
        "=0": "Trash was already empty",
        one: part`Deleted ${{ removed }} item for good`,
        other: part`Deleted ${{ removed }} items for good`,
      },
    )}`,
  );
}

/**
 * A name already used in the folder on screen, said plainly before asking the host, which still
 * decides (its own refusal covers names this list can't see, such as one on disk only).
 */
export function kinFilesNameTaken(
  siblings: ReadonlyArray<Pick<KinFileItem, "id" | "name">>,
  name: string,
  self: KinFileItem["id"] | null,
  resolve: M = mFallback,
): string | null {
  const wanted = name.trim().normalize("NFC");
  const clash = siblings.find((item) => item.id !== self && item.name.normalize("NFC") === wanted);
  return clash === undefined
    ? null
    : resolve(msg`There's already something called ${{ name: clash.name }} in this folder.`);
}

/** Files this device won't send: too large for the upload path, or empty. */
export function kinFilesUploadRefused(
  files: ReadonlyArray<{ readonly name: string; readonly size: number }>,
  resolve: M = mFallback,
): string | null {
  const tooLarge = files.find((file) => file.size > KIN_FILES_MAX_BYTES);
  if (tooLarge !== undefined)
    return resolve(
      msg`${{ name: tooLarge.name }} is larger than ${{ max: kinFileSize(KIN_FILES_MAX_BYTES, resolve) }}, so nothing was uploaded.`,
    );
  const empty = files.find((file) => file.size === 0);
  if (empty !== undefined)
    return resolve(msg`${{ name: empty.name }} is empty, so nothing was uploaded.`);
  return null;
}

/** Moving or copying into a folder: none into itself, below itself, or where it already is. */
export function kinFilesPickerProblem(
  moving: ReadonlyArray<Pick<KinFileItem, "id" | "parentId">>,
  target: { readonly id: KinFileItem["id"]; readonly path: ReadonlyArray<KinFileStep> },
  copy: boolean,
  resolve: M = mFallback,
): string | null {
  const chain = new Set([...target.path.map((step) => step.id), target.id]);
  if (moving.some((item) => chain.has(item.id))) return resolve(KIN_FILES.pickerInside);
  if (!copy && moving.every((item) => item.parentId === target.id))
    return resolve(KIN_FILES.pickerSame);
  return null;
}
