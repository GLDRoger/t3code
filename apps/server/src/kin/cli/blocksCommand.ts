import { KinOrgId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";

import { authLocationFlags, resolveCliAuthConfig } from "../../cli/config.ts";
import * as ServerConfig from "../../config.ts";
import * as KinBlocks from "../blocks/KinBlocks.ts";

export const blocksCommand = Command.make("blocks", {
  ...authLocationFlags,
  days: Flag.Int("days").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 }))),
    Flag.withDefault(7),
  ),
}).pipe(
  Command.withDescription("Print recent rule blocks for this host (read-only)."),
  Command.withHandler(
    Effect.fn("kin.blocks")(function* (flags) {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
        quietLogs: true,
      });
      const { dbPath } = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layer(config)),
      );
      const sqlite = NodeSqliteClient.layer({ filename: dbPath, readonly: true });
      const rows = yield* KinBlocks.KinBlocks.use((blocks) =>
        blocks.top(KinOrgId.make("kin-default"), flags.days),
      ).pipe(Effect.provide(Layer.provide(KinBlocks.layer, sqlite)));
      yield* Console.log("Rule\tAttempted\tWhere\tCount");
      for (const { rule, attempted, place, count } of rows)
        yield* Console.log(`${rule}\t${attempted}\t${place}\t${count}`);
    }),
  ),
);
