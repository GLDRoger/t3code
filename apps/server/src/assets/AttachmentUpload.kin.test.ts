import * as AssetSigner from "./AssetSigner.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { recordTestUploadOwner, testUploadOwner } from "./AttachmentUpload.testkit.ts";
import { deletePendingAttachment } from "./AttachmentUpload.ts";

const layerTest = AssetSigner.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-attachment-upload-" })),
  Layer.provideMerge(
    DocumentText.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

describe("AttachmentUpload", () => {
  it.effect("keeps a pending attachment when deletion is requested by another owner", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const uuid = "00000000-0000-4000-8000-0000000000dd";
      const pendingPath = path.join(config.attachmentsDir, `pending-${uuid}.png`);
      yield* fs.writeFile(pendingPath, Buffer.from("pixels"));
      recordTestUploadOwner(config.attachmentsDir, `pending-${uuid}`);

      yield* deletePendingAttachment(`pending-${uuid}`, testUploadOwner("someone-else"));
      expect(yield* fs.exists(pendingPath)).toBe(true);
    }).pipe(Effect.provide(layerTest)),
  );
});
