import { useAtomValue } from "@effect/atom-react";
import {
  KIN_FILES,
  kinFileActions,
  kinFileMoreLabel,
  kinFileRow,
  kinFilesChangedText,
  kinFilesCrumbs,
  kinFilesEmptied,
  kinFilesEmptyTrashDetail,
  kinFilesEmptyTrashTitle,
  kinFilesNameTaken,
  kinFilesPickerProblem,
  kinFilesRefusal,
  kinFilesSorted,
  kinFilesUploadRefused,
  kinFilesWiderText,
  type KinFileAction,
  type KinFileChangeKind,
  type KinFileIcon,
} from "@t3tools/client-runtime/kin/kinFiles";
import { kinHostLacksCall } from "@t3tools/client-runtime/kin/kinHost";
import { KIN_UNDO_MS } from "@t3tools/client-runtime/kin/kinWorkChanges";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type KinFileId,
  type KinFileItem,
  type KinFilePlanId,
  type KinFilesChangeResult,
  type KinFileStep,
  type KinFilesWhenWider,
  type KinRecordKey,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useMessages } from "gt-react";
import {
  ChevronLeftIcon,
  FileIcon,
  FileImageIcon,
  FileTextIcon,
  FolderIcon,
  FolderPlusIcon,
  LockIcon,
  MoreHorizontalIcon,
  SearchIcon,
  Trash2Icon,
  UploadIcon,
} from "lucide-react";
import { useRef, useState, type DragEvent, type ReactNode } from "react";

import { resolveAssetUrl } from "../assets/assetUrls";
import { Alert, AlertDescription } from "../components/ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../components/ui/empty";
import { Input } from "../components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../components/ui/input-group";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/ui/menu";
import { Spinner } from "../components/ui/spinner";
import { toastManager } from "../components/ui/toast";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "../components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { releaseAttachmentUpload } from "../lib/attachmentUploadQueue";
import { cn } from "../lib/utils";
import { readPreparedConnection } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { KinConfirm } from "./KinConfirm";
import { hasDesktopWindowChrome } from "./kinDesktopWindow";
import { KinLoadFailed, KinWorkNotice, KinWorkRowSkeletons } from "./KinWorkParts";
import { KinSettingsFormDialog } from "./settings/KinSettingsControls";
import { useNowMinuteMs } from "./useKinClock";
import { kinFiles, uploadKinFile } from "./useKinFiles";
import { useKinWorkDirectory, type KinWorkTarget } from "./useKinWork";
import { appAtomRegistry } from "../rpc/atomRegistry";

const ICON: Record<KinFileIcon, typeof FileIcon> = {
  folder: FolderIcon,
  doc: FileTextIcon,
  pdf: FileTextIcon,
  image: FileImageIcon,
  file: FileIcon,
};

const ROW =
  "flex min-w-0 flex-1 items-center gap-3 rounded-md px-2 py-2 text-start outline-none ring-ring hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset";

type Wider = {
  readonly kind: "move" | "copy";
  readonly ids: ReadonlyArray<KinFileId>;
  readonly to: KinFileStep;
  readonly gains: ReadonlyArray<{ readonly name: string }>;
  readonly planId: KinFilePlanId;
};

type Picking = { readonly kind: "move" | "copy"; readonly items: ReadonlyArray<KinFileItem> };

/**
 * Files on the web: the company's folders as a list you walk into, with a path back up, the
 * everyday changes on each item, Trash, and Undo for the last change. The host decides who may.
 */
export function KinFilesPage(
  props: KinWorkTarget & {
    readonly folderId: KinFileId | null;
    readonly trash: boolean;
    readonly onOpenFolder: (id: KinFileId | null) => void;
    readonly onOpenTrash: () => void;
    readonly onOpenDoc: (key: KinRecordKey) => void;
  },
) {
  const { environmentId, orgId, trash } = props;
  const m = useMessages();
  const input = trash
    ? { orgId, view: "trash" as const }
    : props.folderId === null
      ? { orgId }
      : { orgId, folderId: props.folderId };
  const listAtom = kinFiles.list({ environmentId, input });
  const result = useAtomValue(listAtom);
  const listed = Option.getOrNull(AsyncResult.value(result));
  const { names } = useKinWorkDirectory(props, true);
  const now = new Date(useNowMinuteMs());
  const canChange = useAtomValue(kinFiles.move.permissionAtom(environmentId));
  const canEmpty = useAtomValue(kinFiles.emptyTrash.permissionAtom(environmentId));

  const run = {
    get: useAtomCommand(kinFiles.get, { reportFailure: false }),
    search: useAtomCommand(kinFiles.search, { reportFailure: false }),
    makeFolder: useAtomCommand(kinFiles.makeFolder, { reportFailure: false }),
    upload: useAtomCommand(kinFiles.upload, { reportFailure: false }),
    move: useAtomCommand(kinFiles.move, { reportFailure: false }),
    copy: useAtomCommand(kinFiles.copy, { reportFailure: false }),
    rename: useAtomCommand(kinFiles.rename, { reportFailure: false }),
    trash: useAtomCommand(kinFiles.trash, { reportFailure: false }),
    restore: useAtomCommand(kinFiles.restore, { reportFailure: false }),
    emptyTrash: useAtomCommand(kinFiles.emptyTrash, { reportFailure: false }),
    undo: useAtomCommand(kinFiles.undo, { reportFailure: false }),
  };

  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  const [renaming, setRenaming] = useState<KinFileItem | null>(null);
  const [picking, setPicking] = useState<Picking | null>(null);
  const [wider, setWider] = useState<Wider | null>(null);
  const [emptying, setEmptying] = useState(false);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<{
    readonly query: string;
    readonly items: ReadonlyArray<{
      readonly item: KinFileItem;
      readonly path: ReadonlyArray<KinFileStep>;
    }>;
    readonly problem: string | null;
  } | null>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);

  const folder = listed?.folder ?? null;
  const crumbs = listed === null || trash ? [] : kinFilesCrumbs(listed, m);
  const items = listed === null ? [] : kinFilesSorted(listed.items);
  const searching = !trash && query.trim() !== "";
  const canAdd = canChange && !trash && folder !== null;

  const refresh = () => appAtomRegistry.refresh(listAtom);
  const leave = () => {
    if (searchTimer.current !== null) clearTimeout(searchTimer.current);
    setQuery("");
    setHits(null);
    setProblem(null);
  };
  const openFolder = (id: KinFileId | null) => {
    leave();
    props.onOpenFolder(id);
  };
  const openTrash = () => {
    leave();
    props.onOpenTrash();
  };
  const refused = kinFilesRefusal;

  /** One change: its toast with Undo, or the refusal in the host's words (returned, not shown). */
  const settle = (
    kind: KinFileChangeKind,
    answer: Awaited<ReturnType<typeof run.move>>,
    to: KinFileStep | null,
  ): string | null => {
    if (!AsyncResult.isSuccess(answer))
      return refused(
        AsyncResult.isFailure(answer) ? squashAtomCommandFailure(answer) : null,
        m(KIN_FILES.changeFailed),
      );
    const value: KinFilesChangeResult = answer.value;
    if (value._tag === "wider") return kinFilesWiderText(value.gains, m);
    setProblem(null);
    // The hits were read before this change; ask again so a renamed or moved row is current.
    if (searching) search(query);
    const folderName = to === null ? null : to.name === "" ? m(KIN_FILES.top) : to.name;
    const id = toastManager.add({
      type: "success",
      title: kinFilesChangedText(kind, value, folderName, m),
      ...(kind === "undo"
        ? {}
        : {
            timeout: KIN_UNDO_MS,
            actionProps: {
              children: m(KIN_FILES.undo),
              onClick: () => {
                toastManager.close(id);
                void undo(value.batchId);
              },
            },
          }),
    });
    return null;
  };
  /** A change started from the list says its refusal above the list. */
  const shown = (said: string | null) => {
    if (said !== null) setProblem(said);
  };

  const undo = async (batchId: string) =>
    shown(settle("undo", await run.undo({ environmentId, input: { orgId, batchId } }), null));

  /** Null once done, or once the "who would see it" question is up; else the refusal. */
  const moveOrCopy = async (
    kind: "move" | "copy",
    ids: ReadonlyArray<KinFileId>,
    to: KinFileStep,
    whenWider?: KinFilesWhenWider,
    plan?: KinFilePlanId,
  ) => {
    const command = kind === "move" ? run.move : run.copy;
    const answer = await command({
      environmentId,
      input: {
        orgId,
        ids,
        toId: to.id,
        ...(whenWider === undefined ? {} : { whenWider }),
        ...(plan === undefined ? {} : { plan }),
      },
    });
    if (AsyncResult.isSuccess(answer) && answer.value._tag === "wider") {
      setWider({ kind, ids, to, gains: answer.value.gains, planId: answer.value.planId });
      return null;
    }
    return settle(kind, answer, to);
  };

  const act = async (action: KinFileAction, item: KinFileItem) => {
    setProblem(null);
    switch (action) {
      case "open":
        return open(item);
      case "rename":
        return setRenaming(item);
      case "move":
      case "copy":
        return setPicking({ kind: action, items: [item] });
      case "trash":
        return shown(
          settle(
            "trash",
            await run.trash({ environmentId, input: { orgId, ids: [item.id] } }),
            null,
          ),
        );
      case "restore":
        return shown(
          settle(
            "restore",
            await run.restore({ environmentId, input: { orgId, ids: [item.id] } }),
            null,
          ),
        );
    }
  };

  const open = async (item: KinFileItem) => {
    if (item.kind === "folder") return openFolder(item.id);
    if (item.doc !== undefined) return props.onOpenDoc(item.doc.key as KinRecordKey);
    const answer = await run.get({ environmentId, input: { orgId, id: item.id } });
    const failed = m(KIN_FILES.openFailed);
    if (!AsyncResult.isSuccess(answer))
      return setProblem(
        refused(AsyncResult.isFailure(answer) ? squashAtomCommandFailure(answer) : null, failed),
      );
    const connection = readPreparedConnection(environmentId);
    const opened = answer.value.open;
    const url =
      connection === null || opened === undefined
        ? null
        : resolveAssetUrl(connection.httpBaseUrl, opened.url);
    if (url === null || opened === undefined) return setProblem(failed);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = opened.name;
    anchor.rel = "noreferrer";
    anchor.click();
  };

  const upload = async (files: ReadonlyArray<File>) => {
    if (folder === null || files.length === 0) return;
    setProblem(null);
    const local = kinFilesUploadRefused(files, m);
    if (local !== null) return setProblem(local);
    const held = new Set<string>();
    setBusy(m(KIN_FILES.uploading));
    try {
      for (let start = 0; start < files.length; start += PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
        const chunk = files.slice(start, start + PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
        const attachments = await Promise.all(
          chunk.map((file) => uploadKinFile(environmentId, file, held, m(KIN_FILES.uploadFailed))),
        );
        const answer = await run.upload({
          environmentId,
          input: { orgId, parentId: folder.id, attachments },
        });
        const said = settle("upload", answer, null);
        if (said !== null) {
          setProblem(said);
          break;
        }
      }
    } catch (cause) {
      setProblem(
        cause instanceof Error && cause.message !== "" ? cause.message : m(KIN_FILES.uploadFailed),
      );
    }
    for (const id of held) releaseAttachmentUpload(id);
    setBusy(null);
  };

  const search = (text: string) => {
    setQuery(text);
    if (searchTimer.current !== null) clearTimeout(searchTimer.current);
    const wanted = text.trim();
    if (wanted === "") return setHits(null);
    searchTimer.current = setTimeout(() => {
      void run
        .search({ environmentId, input: { orgId, query: wanted, limit: 50 } })
        .then((answer) =>
          setHits(
            AsyncResult.isSuccess(answer)
              ? { query: wanted, items: answer.value.hits, problem: null }
              : {
                  query: wanted,
                  items: [],
                  problem: refused(
                    AsyncResult.isFailure(answer) ? squashAtomCommandFailure(answer) : null,
                    m(KIN_FILES.searchFailed),
                  ),
                },
          ),
        );
    }, 250);
  };

  const dropOver = (event: DragEvent) => {
    if (!canAdd || searching || !event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!over) setOver(true);
  };

  const header = (
    <WorkspacePageHeader electron={hasDesktopWindowChrome}>
      <WorkspaceBreadcrumb ariaLabel={m(KIN_FILES.title)}>
        {trash ? (
          <>
            <WorkspaceBreadcrumbItem>
              <button
                type="button"
                className="truncate outline-none hover:text-foreground focus-visible:underline"
                onClick={() => openFolder(null)}
              >
                {m(KIN_FILES.title)}
              </button>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator />
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">{m(KIN_FILES.trash)}</h1>
            </WorkspaceBreadcrumbItem>
          </>
        ) : crumbs.length === 0 ? (
          <WorkspaceBreadcrumbItem current>
            <h1 className="truncate">{m(KIN_FILES.title)}</h1>
          </WorkspaceBreadcrumbItem>
        ) : (
          crumbs.map((crumb, index) => {
            const last = index === crumbs.length - 1;
            // On a narrow screen only the folder you are in and the one above it show.
            const hidden = index < crumbs.length - 2 ? "hidden sm:flex" : "";
            const sepHidden = index - 1 < crumbs.length - 2 ? "hidden sm:flex" : "";
            return [
              index === 0 ? null : (
                <WorkspaceBreadcrumbSeparator key={`${crumb.id}-sep`} className={sepHidden} />
              ),
              <WorkspaceBreadcrumbItem key={crumb.id} current={last} className={hidden}>
                {last ? (
                  <h1 className="truncate">{crumb.name}</h1>
                ) : (
                  <button
                    type="button"
                    className="max-w-24 truncate outline-none hover:text-foreground focus-visible:underline sm:max-w-40"
                    onClick={() => openFolder(crumb.top ? null : crumb.id)}
                  >
                    {crumb.name}
                  </button>
                )}
              </WorkspaceBreadcrumbItem>,
            ];
          })
        )}
      </WorkspaceBreadcrumb>
      <div className="ms-auto flex shrink-0 items-center gap-1.5">
        {trash ? (
          canEmpty && items.length > 0 ? (
            <Button size="sm" variant="destructive-outline" onClick={() => setEmptying(true)}>
              <Trash2Icon />
              {m(KIN_FILES.emptyTrash)}
            </Button>
          ) : null
        ) : (
          <>
            {canAdd ? (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={m(KIN_FILES.newFolder)}
                  onClick={() => setMaking(true)}
                >
                  <FolderPlusIcon />
                  <span className="hidden sm:inline">{m(KIN_FILES.newFolder)}</span>
                </Button>
                <Button
                  size="sm"
                  aria-label={m(KIN_FILES.upload)}
                  disabled={busy !== null}
                  onClick={() => fileInput.current?.click()}
                >
                  <UploadIcon />
                  <span className="hidden sm:inline">{m(KIN_FILES.upload)}</span>
                </Button>
                <input
                  ref={fileInput}
                  type="file"
                  multiple
                  hidden
                  onChange={(event) => {
                    const chosen = [...(event.target.files ?? [])];
                    event.target.value = "";
                    void upload(chosen);
                  }}
                />
              </>
            ) : null}
            <Button size="sm" variant="ghost" aria-label={m(KIN_FILES.trash)} onClick={openTrash}>
              <Trash2Icon />
              <span className="hidden sm:inline">{m(KIN_FILES.trash)}</span>
            </Button>
          </>
        )}
      </div>
    </WorkspacePageHeader>
  );

  let body: ReactNode;
  if (AsyncResult.isFailure(result) && listed === null) {
    body = kinHostLacksCall(result.cause) ? (
      <KinWorkNotice title={m(KIN_FILES.off.title)} detail={m(KIN_FILES.off.detail)} />
    ) : (
      <KinLoadFailed
        what={m(trash ? KIN_FILES.trashLoadFailed : KIN_FILES.loadFailed)}
        cause={result.cause}
        onRetry={refresh}
        className="mx-auto w-full max-w-4xl p-4"
      />
    );
  } else if (listed === null) {
    body = (
      <div className="mx-auto w-full max-w-4xl p-4" role="status" aria-label={m(KIN_FILES.title)}>
        <KinWorkRowSkeletons />
      </div>
    );
  } else if (searching) {
    body =
      hits === null || hits.query !== query.trim() ? (
        <div className="mx-auto flex w-full max-w-4xl justify-center p-6" role="status">
          <Spinner />
        </div>
      ) : hits.items.length === 0 ? (
        <p className="mx-auto w-full max-w-4xl px-6 py-6 text-sm text-muted-foreground">
          {hits.problem ?? m(KIN_FILES.searchNothing)}
        </p>
      ) : (
        <FileList>
          {hits.items.map(({ item, path }) => (
            <FileRow
              key={item.id}
              item={item}
              where={kinFilesCrumbs({ path }, m)
                .map((step) => step.name)
                .join(" › ")}
              names={names}
              now={now}
              canChange={canChange}
              onAct={(action) => void act(action, item)}
            />
          ))}
        </FileList>
      );
  } else if (items.length === 0) {
    body = trash ? (
      <Empty size="compact">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Trash2Icon />
          </EmptyMedia>
          <EmptyTitle>{m(KIN_FILES.emptyTrashView)}</EmptyTitle>
          <EmptyDescription>{m(KIN_FILES.emptyTrashViewDetail)}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    ) : (
      <Empty size="compact">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FolderIcon />
          </EmptyMedia>
          <EmptyTitle>{m(KIN_FILES.emptyFolder)}</EmptyTitle>
          <EmptyDescription>
            {canAdd ? m(KIN_FILES.emptyFolderDetail) : m(KIN_FILES.emptyFolderReadOnly)}
          </EmptyDescription>
        </EmptyHeader>
        {canAdd ? (
          <EmptyContent>
            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={() => setMaking(true)}>
                <FolderPlusIcon />
                {m(KIN_FILES.newFolder)}
              </Button>
              <Button size="sm" onClick={() => fileInput.current?.click()}>
                <UploadIcon />
                {m(KIN_FILES.upload)}
              </Button>
            </div>
          </EmptyContent>
        ) : null}
      </Empty>
    );
  } else {
    body = (
      <>
        {trash ? (
          <p className="mx-auto w-full max-w-4xl px-6 pt-3 text-xs text-muted-foreground">
            {m(KIN_FILES.trashKept)}
          </p>
        ) : null}
        <FileList columns={!trash}>
          {items.map((item) => (
            <FileRow
              key={item.id}
              item={item}
              where={null}
              names={names}
              now={now}
              canChange={canChange}
              onAct={(action) => void act(action, item)}
            />
          ))}
        </FileList>
      </>
    );
  }

  return (
    <>
      {header}
      <div
        className={cn(
          "relative flex min-h-0 flex-1 flex-col overflow-y-auto scrollbar-gutter-both",
          over && "ring-2 ring-primary ring-inset",
        )}
        onDragOver={dropOver}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false);
        }}
        onDrop={(event) => {
          if (!over) return;
          event.preventDefault();
          setOver(false);
          void upload([...event.dataTransfer.files]);
        }}
      >
        {trash ? null : (
          <div className="mx-auto w-full max-w-4xl px-4 pt-3">
            <InputGroup>
              <InputGroupAddon>
                <SearchIcon aria-hidden />
              </InputGroupAddon>
              <InputGroupInput
                size="sm"
                type="text"
                role="searchbox"
                enterKeyHint="search"
                placeholder={m(KIN_FILES.search)}
                aria-label={m(KIN_FILES.search)}
                spellCheck={false}
                autoComplete="off"
                value={query}
                onChange={(event) => search(event.target.value)}
              />
            </InputGroup>
          </div>
        )}
        {problem === null ? null : (
          <div className="mx-auto w-full max-w-4xl px-4 pt-3">
            <Alert variant="error">
              <AlertDescription role="alert">{problem}</AlertDescription>
            </Alert>
          </div>
        )}
        {busy === null ? null : (
          <p
            role="status"
            className="mx-auto flex w-full max-w-4xl items-center gap-2 px-6 pt-3 text-xs text-muted-foreground"
          >
            <Spinner className="size-3.5" />
            {busy}
          </p>
        )}
        {body}
        {over ? (
          <p className="pointer-events-none sticky bottom-4 mx-auto mt-auto rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground shadow-sm">
            {m(KIN_FILES.dropHere)}
          </p>
        ) : null}
      </div>
      {making && folder !== null ? (
        <NameDialog
          title={m(KIN_FILES.newFolder)}
          label={m(KIN_FILES.newFolderName)}
          submit={m(KIN_FILES.make)}
          initial=""
          taken={(name) => kinFilesNameTaken(items, name, null, m)}
          onSubmit={async (name) => {
            const answer = await run.makeFolder({
              environmentId,
              input: { orgId, parentId: folder.id, name },
            });
            return settle("makeFolder", answer, null);
          }}
          onClose={() => setMaking(false)}
        />
      ) : null}
      {renaming === null ? null : (
        <NameDialog
          title={m(KIN_FILES.renameTitle)}
          label={m(KIN_FILES.name)}
          submit={m(KIN_FILES.renameSave)}
          initial={renaming.name}
          stemOnly={renaming.kind === "file"}
          taken={(name) =>
            renaming.parentId === folder?.id ? kinFilesNameTaken(items, name, renaming.id, m) : null
          }
          onSubmit={async (name) => {
            if (name === renaming.name) return null;
            const answer = await run.rename({
              environmentId,
              input: { orgId, id: renaming.id, name },
            });
            return settle("rename", answer, null);
          }}
          onClose={() => setRenaming(null)}
        />
      )}
      {picking === null ? null : (
        <FolderPicker
          {...props}
          picking={picking}
          start={folder?.id ?? null}
          onPick={(to) =>
            moveOrCopy(
              picking.kind,
              picking.items.map((item) => item.id),
              to,
            )
          }
          onClose={() => setPicking(null)}
        />
      )}
      <WiderDialog
        wider={wider}
        onChoose={(whenWider) => {
          const asked = wider;
          setWider(null);
          setPicking(null);
          if (asked === null) return;
          void moveOrCopy(
            asked.kind,
            asked.ids,
            asked.to,
            whenWider,
            whenWider === "widen" ? asked.planId : undefined,
          ).then(shown);
        }}
        onClose={() => setWider(null)}
      />
      <KinConfirm
        ask={
          emptying
            ? {
                title: kinFilesEmptyTrashTitle(items.length, m),
                detail: kinFilesEmptyTrashDetail(
                  items.map((item) => item.name),
                  m,
                ),
                action: m(KIN_FILES.emptyTrashConfirm),
                destructive: true,
              }
            : null
        }
        onConfirm={() =>
          void run
            .emptyTrash({ environmentId, input: { orgId, count: items.length } })
            .then((answer) => {
              if (AsyncResult.isSuccess(answer)) {
                setProblem(null);
                toastManager.add({
                  type: "success",
                  title: kinFilesEmptied(answer.value.removed, m),
                });
              } else
                setProblem(
                  refused(
                    AsyncResult.isFailure(answer) ? squashAtomCommandFailure(answer) : null,
                    m(KIN_FILES.changeFailed),
                  ),
                );
            })
        }
        onClose={() => setEmptying(false)}
      />
    </>
  );
}

function FileList(props: { readonly children: ReactNode; readonly columns?: boolean }) {
  const m = useMessages();
  return (
    <div className="mx-auto w-full max-w-4xl px-4 pt-2 pb-6">
      {props.columns === false ? null : (
        <div
          aria-hidden
          className="hidden gap-3 border-b border-border/60 px-2 pb-1.5 text-xs font-medium text-muted-foreground sm:flex"
        >
          <span className="ms-7 min-w-0 flex-1">{m(KIN_FILES.name)}</span>
          <span className="w-20 shrink-0">{m(KIN_FILES.kind)}</span>
          <span className="w-16 shrink-0 text-end">{m(KIN_FILES.size)}</span>
          <span className="w-44 shrink-0">{m(KIN_FILES.changed)}</span>
          <span className="w-7 shrink-0" />
        </div>
      )}
      <ul className="flex flex-col">{props.children}</ul>
    </div>
  );
}

function FileRow(props: {
  readonly item: KinFileItem;
  /** In search results: the folder it is in. */
  readonly where: string | null;
  readonly names: Parameters<typeof kinFileRow>[1];
  readonly now: Date;
  readonly canChange: boolean;
  readonly onAct: (action: KinFileAction) => void;
}) {
  const m = useMessages();
  const { item } = props;
  const row = kinFileRow(item, props.names, props.now, m);
  const Icon = ICON[row.icon];
  const actions = kinFileActions(item, m).filter((one) => one.action === "open" || props.canChange);
  const inTrash = item.trashed !== undefined;
  const label = (action: KinFileAction) =>
    action === "open"
      ? item.doc !== undefined
        ? m(KIN_FILES.openInDocs)
        : item.kind === "folder"
          ? m(KIN_FILES.open)
          : m(KIN_FILES.download)
      : m(
          {
            rename: KIN_FILES.rename,
            move: KIN_FILES.move,
            copy: KIN_FILES.copy,
            trash: KIN_FILES.toTrash,
            restore: KIN_FILES.restore,
          }[action],
        );
  const offReason = actions.find((one) => one.off !== null)?.off ?? undefined;
  const meta = [row.kind, row.size].filter((one) => one !== "").join(" · ");
  return (
    <li className="flex min-w-0 items-center gap-1 border-b border-border/60 py-0.5">
      {inTrash ? (
        <div className={cn(ROW, "hover:bg-transparent")}>
          <RowName icon={<Icon />} row={row} where={props.where} meta={row.trashed ?? meta} />
        </div>
      ) : (
        <button
          type="button"
          className={ROW}
          aria-label={row.accessibilityLabel}
          onClick={() => props.onAct("open")}
        >
          <RowName
            icon={<Icon />}
            row={row}
            where={props.where}
            meta={[meta, row.changed].filter((one) => one !== "").join(" · ")}
          />
          <span className="hidden w-20 shrink-0 truncate text-xs text-muted-foreground sm:block">
            {row.kind}
          </span>
          <span className="hidden w-16 shrink-0 text-end text-xs text-muted-foreground tabular-nums sm:block">
            {row.size}
          </span>
          <span className="hidden w-44 shrink-0 truncate text-xs text-muted-foreground sm:block">
            {row.changed}
          </span>
        </button>
      )}
      {inTrash && actions.some((one) => one.action === "restore") ? (
        <Button
          size="xs"
          variant="outline"
          disabled={actions.find((one) => one.action === "restore")?.off != null}
          title={actions.find((one) => one.action === "restore")?.off ?? undefined}
          onClick={() => props.onAct("restore")}
        >
          {m(KIN_FILES.restore)}
        </Button>
      ) : inTrash ? null : (
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={kinFileMoreLabel(item.name, m)}
              />
            }
          >
            <MoreHorizontalIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            {actions.map((one) => (
              <MenuItem
                key={one.action}
                disabled={one.off !== null}
                title={one.off ?? undefined}
                variant={one.action === "trash" ? "destructive" : "default"}
                onClick={() => props.onAct(one.action)}
              >
                {label(one.action)}
              </MenuItem>
            ))}
            {offReason === undefined ? null : (
              <p className="max-w-56 px-2 py-1.5 text-xs text-muted-foreground">{offReason}</p>
            )}
          </MenuPopup>
        </Menu>
      )}
    </li>
  );
}

function RowName(props: {
  readonly icon: ReactNode;
  readonly row: ReturnType<typeof kinFileRow>;
  readonly where: string | null;
  readonly meta: string;
}) {
  const m = useMessages();
  const { row } = props;
  return (
    <>
      <span
        aria-hidden
        className={cn(
          "flex size-4 shrink-0 text-muted-foreground [&>svg]:size-4",
          row.icon === "folder" && "text-foreground",
        )}
      >
        {props.icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-sm text-foreground">{row.name}</span>
          {row.ownersOnly ? (
            <Badge size="sm" variant="outline">
              <LockIcon />
              {m(KIN_FILES.ownersOnly)}
            </Badge>
          ) : null}
          {row.untrusted ? (
            <Badge size="sm" variant="warning">
              {m(KIN_FILES.fromOutside)}
            </Badge>
          ) : null}
        </span>
        {props.where === null ? null : (
          <span className="truncate text-xs text-muted-foreground">{props.where}</span>
        )}
        <span className="truncate text-xs text-muted-foreground sm:hidden">{props.meta}</span>
        {row.trashed === null ? null : (
          <span className="hidden truncate text-xs text-muted-foreground sm:block">
            {row.trashed}
          </span>
        )}
      </span>
    </>
  );
}

/** New folder and Rename: one name, the host's refusal shown under it. */
function NameDialog(props: {
  readonly title: string;
  readonly label: string;
  readonly submit: string;
  readonly initial: string;
  /** Selects the name without its extension, as a file manager does. */
  readonly stemOnly?: boolean;
  /** A clash with a name already in the folder, said before the host is asked. */
  readonly taken: (name: string) => string | null;
  readonly onSubmit: (name: string) => Promise<string | null>;
  readonly onClose: () => void;
}) {
  const [name, setName] = useState(props.initial);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const trimmed = name.trim();
  return (
    <KinSettingsFormDialog
      title={props.title}
      submitLabel={props.submit}
      busy={busy}
      notReady={trimmed === "" ? "" : null}
      problem={problem}
      onSubmit={() => {
        const clash = props.taken(trimmed);
        if (clash !== null) return setProblem(clash);
        setBusy(true);
        void props.onSubmit(trimmed).then((refusal) => {
          setBusy(false);
          if (refusal === null) props.onClose();
          else setProblem(refusal);
        });
      }}
      onClose={props.onClose}
    >
      <Input
        aria-label={props.label}
        placeholder={props.label}
        value={name}
        autoFocus
        maxLength={255}
        ref={(node) => {
          if (node === null || node.dataset.selected === "1") return;
          node.dataset.selected = "1";
          const dot = props.stemOnly === true ? props.initial.lastIndexOf(".") : -1;
          node.setSelectionRange(0, dot > 0 ? dot : props.initial.length);
        }}
        onChange={(event) => {
          setName(event.target.value);
          setProblem(null);
        }}
      />
    </KinSettingsFormDialog>
  );
}

/** "Move to…" and "Make a copy": walk the folders, then put it here. */
function FolderPicker(
  props: KinWorkTarget & {
    readonly picking: Picking;
    readonly start: KinFileId | null;
    readonly onPick: (to: KinFileStep) => Promise<string | null>;
    readonly onClose: () => void;
  },
) {
  const m = useMessages();
  const [at, setAt] = useState<KinFileId | null>(props.start);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const result = useAtomValue(
    kinFiles.list({
      environmentId: props.environmentId,
      input: at === null ? { orgId: props.orgId } : { orgId: props.orgId, folderId: at },
    }),
  );
  const listed = Option.getOrNull(AsyncResult.value(result));
  const here = listed?.folder ?? null;
  const folders =
    listed === null ? [] : kinFilesSorted(listed.items).filter((item) => item.kind === "folder");
  const copy = props.picking.kind === "copy";
  const notHere =
    here === null || listed === null
      ? null
      : kinFilesPickerProblem(props.picking.items, { id: here.id, path: listed.path }, copy, m);
  const hereName = here === null ? "" : here.parentId === null ? m(KIN_FILES.top) : here.name;
  const up = listed?.path.at(-1) ?? null;
  const name = props.picking.items[0]?.name ?? "";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) props.onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{m(copy ? KIN_FILES.pickerCopyTitle : KIN_FILES.pickerTitle)}</DialogTitle>
          <DialogDescription>
            <span className="block truncate">{name}</span>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              {up === null ? null : (
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={m(KIN_FILES.pickerUp)}
                  onClick={() => {
                    setProblem(null);
                    setAt(listed?.path.length === 1 ? null : up.id);
                  }}
                >
                  <ChevronLeftIcon />
                </Button>
              )}
              <FolderIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="truncate text-sm font-medium">{hereName}</span>
            </div>
            <ul className="flex max-h-72 min-h-24 flex-col overflow-y-auto rounded-md border border-border/70 p-1">
              {listed === null ? (
                <li className="flex justify-center p-4" role="status">
                  <Spinner />
                </li>
              ) : folders.length === 0 ? (
                <li className="px-2 py-3 text-xs text-muted-foreground">
                  {m(KIN_FILES.pickerEmpty)}
                </li>
              ) : (
                folders.map((one) => (
                  <li key={one.id}>
                    <button
                      type="button"
                      className={cn(ROW, "w-full py-1.5")}
                      onClick={() => {
                        setProblem(null);
                        setAt(one.id);
                      }}
                    >
                      <FolderIcon aria-hidden className="size-4 shrink-0" />
                      <span className="truncate text-sm">{one.name}</span>
                    </button>
                  </li>
                ))
              )}
            </ul>
            {problem === null ? (
              notHere === null ? null : (
                <p className="text-xs text-muted-foreground">{notHere}</p>
              )
            ) : (
              <Alert variant="error">
                <AlertDescription role="alert">{problem}</AlertDescription>
              </Alert>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={props.onClose}>
            {m(KIN_FILES.cancel)}
          </Button>
          <Button
            disabled={busy || here === null || notHere !== null}
            onClick={() => {
              if (here === null) return;
              setBusy(true);
              void props.onPick({ id: here.id, name: here.name }).then((refusal) => {
                setBusy(false);
                if (refusal === null) props.onClose();
                else setProblem(refusal);
              });
            }}
          >
            {m(copy ? KIN_FILES.copyHere : KIN_FILES.moveHere)}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Moving into a folder more people may open: say who, and let the person choose. */
function WiderDialog(props: {
  readonly wider: Wider | null;
  readonly onChoose: (whenWider: KinFilesWhenWider) => void;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  return (
    <AlertDialog
      open={props.wider !== null}
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{m(KIN_FILES.widerTitle)}</AlertDialogTitle>
          <AlertDialogDescription>
            {props.wider === null ? "" : kinFilesWiderText(props.wider.gains, m)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            {m(KIN_FILES.cancel)}
          </AlertDialogClose>
          <Button variant="outline" onClick={() => props.onChoose("keepNarrow")}>
            {m(KIN_FILES.keepNarrow)}
          </Button>
          <Button onClick={() => props.onChoose("widen")}>{m(KIN_FILES.widen)}</Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
