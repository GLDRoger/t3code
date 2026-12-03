// @effect-diagnostics nodeBuiltinImport:off -- CI-only diagnostics use the committed synthetic fixture.
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { KIN_DEFAULT_HOME_CURRENCY } from "@t3tools/contracts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

import * as ServerConfig from "../../../config.ts";
import * as Scope from "../../../process/agentScope.ts";
import * as ProcessRunner from "../../../processRunner.ts";
import { pdf } from "./statementPdf.testkit.ts";
import { READER_LIMITS, runReader } from "./statementReader.ts";

const scope = Layer.effect(AgentScope, Scope.make).pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "kin-statement-diag-" })),
  Layer.provide(NodeServices.layer),
  Layer.provide(Logger.layer([])),
);
const locked = NodeFS.readFileSync(
  new URL("./fixtures/statement-layout-a-locked.pdf", import.meta.url),
);
const large = pdf([[[{ x: 40, text: "Invented Bank" }]]], undefined, {
  dict: "/Filter [/FlateDecode /RunLengthDecode]",
  data: new Uint8Array(
    NodeZlib.deflateSync(Buffer.alloc(30 * 1024 * 1024, Buffer.from([0x81, 0x00]))),
  ),
});
const probe = Effect.gen(function* () {
  process.stderr.write("Locked fixture\n");
  yield* runReader(locked, KIN_DEFAULT_HOME_CURRENCY);
  process.stderr.write("Existing decompression limit fixture\n");
  yield* runReader(large, KIN_DEFAULT_HOME_CURRENCY, undefined, {
    ...READER_LIMITS,
    precheck: false,
  });
});
await Effect.runPromise(probe);
await Effect.runPromise(probe.pipe(Effect.provide(scope)));

await Effect.runPromise(
  Effect.gen(function* () {
    const live = yield* AgentScope;
    process.stderr.write("Locked fixture with TasksMax=12\n");
    yield* runReader(locked, KIN_DEFAULT_HOME_CURRENCY).pipe(
      Effect.provideService(AgentScope, {
        ...live,
        wrap: (input) =>
          live.wrap({
            ...input,
            properties: input.properties?.map((property) =>
              property === "TasksMax=64" ? "TasksMax=12" : property,
            ),
          }),
      }),
    );
  }).pipe(Effect.provide(scope)),
);
