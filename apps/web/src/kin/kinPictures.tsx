import {
  createKinPeopleFaces,
  kinPersonSeed,
  type KinPersonFace,
} from "@t3tools/client-runtime/kin/kinProfiles";
import type { EnvironmentId, KinPersonProfile } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useSyncExternalStore } from "react";

import { useAssetUrls } from "../assets/assetUrls";
import { useKinHost } from "./useKinHost";
import { useKinProfileResult } from "./useKinWork";

/** People's names and chosen pictures, by avatar seed. `KinPicturesHost` keeps it current. */
const kinPeopleFaces = createKinPeopleFaces();

export function useKinPersonFace(seed: string): KinPersonFace | undefined {
  return useSyncExternalStore(kinPeopleFaces.subscribe, () => kinPeopleFaces.get(seed));
}

export { useKinProfileResult as useKinProfiles } from "./useKinWork";

/** Reads everyone's name and picture once for the Kin host, so every avatar slot can show it. */
export function KinPicturesHost() {
  const host = useKinHost();
  const ready = host._tag === "host" && host.probe._tag === "ready" ? host : null;
  const orgId =
    ready !== null && ready.probe._tag === "ready" ? (ready.probe.orgs.me[0]?.orgId ?? null) : null;
  const result = useKinProfileResult(ready?.environmentId ?? null, orgId);
  const profiles =
    result === null ? [] : (Option.getOrNull(AsyncResult.value(result))?.profiles ?? []);
  if (ready === null) return null;
  return <PictureUrls environmentId={ready.environmentId} profiles={profiles} />;
}

function PictureUrls(props: {
  readonly environmentId: EnvironmentId;
  readonly profiles: ReadonlyArray<KinPersonProfile>;
}) {
  const pictured = props.profiles.filter((profile) => profile.pictureId !== null);
  const urls = useAssetUrls(
    props.environmentId,
    pictured.map((profile) => ({
      _tag: "attachment" as const,
      attachmentId: profile.pictureId ?? "",
      fileName: "picture",
    })),
  );
  const pictures = new Map(pictured.map((profile, index) => [profile.personId, urls[index]]));
  const faces = props.profiles.map(
    (profile) =>
      [
        kinPersonSeed(profile.personId),
        { name: profile.displayName, picture: pictures.get(profile.personId) ?? null },
      ] as const,
  );
  const key = JSON.stringify(faces);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes names and signed picture URLs to the avatar store every avatar slot reads
  useEffect(() => {
    kinPeopleFaces.set(new Map(JSON.parse(key) as Array<[string, KinPersonFace]>));
  }, [key]);
  return null;
}
