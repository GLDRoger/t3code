import { KinFileId, KinOrgId, type EnvironmentId } from "@t3tools/contracts";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";

import { KinFilesPage } from "../kin/KinFilesPage";
import { KIN_PLACE_PATH, validatedSearch } from "../kin/kinPlaces";

const isFileId = Schema.is(KinFileId);

interface KinFilesSearch {
  readonly folder?: KinFileId;
  readonly view?: "trash";
}

export const Route = createFileRoute("/_chat/kin/$environmentId/$orgId/files")({
  // The open folder rides in the address, so Back walks up and a folder can be linked to.
  validateSearch: (search: Record<string, unknown>): KinFilesSearch =>
    validatedSearch<KinFilesSearch>(search, ["folder", "view"], {
      ...(isFileId(search.folder) ? { folder: search.folder } : {}),
      ...(search.view === "trash" ? { view: "trash" as const } : {}),
    }),
  component: KinFilesRoute,
});

function KinFilesRoute() {
  const { environmentId, orgId } = Route.useParams();
  const { folder, view } = Route.useSearch();
  const navigate = useNavigate();
  const params = { environmentId, orgId };
  return (
    <KinFilesPage
      key={`${environmentId}:${orgId}`}
      environmentId={environmentId as EnvironmentId}
      orgId={KinOrgId.make(orgId)}
      folderId={folder ?? null}
      trash={view === "trash"}
      onOpenFolder={(id) =>
        void navigate({
          to: "/kin/$environmentId/$orgId/files",
          params,
          search: id === null ? {} : { folder: id },
        })
      }
      onOpenTrash={() =>
        void navigate({ to: "/kin/$environmentId/$orgId/files", params, search: { view: "trash" } })
      }
      onOpenDoc={(key) => void navigate({ to: KIN_PLACE_PATH.docs, params, search: { doc: key } })}
    />
  );
}
