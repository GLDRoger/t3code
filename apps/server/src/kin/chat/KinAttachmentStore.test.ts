import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as AttachmentStore from "./KinAttachmentStore.ts";

it.effect(
  "saves pages, documents and pictures under new names without replacing existing files",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const attachmentsDir = path.join(config.attachmentsDir, "new", "files");
      const bytes = new TextEncoder().encode("new bytes");
      const previous = "previous bytes";
      const writes: string[] = [];
      let collide = false;
      const seedCollision = (file: string) => {
        writes.push(file);
        return collide ? fs.writeFileString(file, previous) : Effect.void;
      };
      const services = yield* Layer.build(
        AttachmentStore.layer.pipe(
          Layer.provide(Layer.mock(DocumentText.DocumentText)({})),
          Layer.provide(ServerConfig.layer({ ...config, attachmentsDir })),
          Layer.provide(
            Layer.succeed(FileSystem.FileSystem, {
              ...fs,
              writeFile: (file, data, options) =>
                seedCollision(file).pipe(Effect.andThen(fs.writeFile(file, data, options))),
              writeFileString: (file, data, options) =>
                seedCollision(file).pipe(Effect.andThen(fs.writeFileString(file, data, options))),
            }),
          ),
        ),
      );
      const store = yield* AttachmentStore.KinAttachmentStore.pipe(Effect.provideContext(services));
      for (const [save, suffix, extension, error] of [
        [store.storePage("new bytes"), "-html", "html", "The page could not be saved."],
        [store.storeFile(bytes, "pdf"), "-pdf", "pdf", "The file could not be saved."],
        [store.storeImage(bytes), "", "png", "The picture could not be saved."],
      ] as const) {
        collide = false;
        const id = yield* save;
        expect(id).toMatch(new RegExp(`^kin-chat-[a-f0-9-]{36}${suffix}$`));
        const file = path.join(attachmentsDir, `${id}.${extension}`);
        expect(yield* fs.readFileString(file)).toBe("new bytes");

        collide = true;
        expect(yield* save.pipe(Effect.flip)).toMatchObject({
          _tag: "KinChatError",
          reason: "invalid_state",
          message: error,
        });
        expect(yield* fs.readFileString(writes.at(-1)!)).toBe(previous);
      }
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "kin-saved-attachments-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
