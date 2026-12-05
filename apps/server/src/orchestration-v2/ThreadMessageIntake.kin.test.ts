import * as DocumentText from "../provider/DocumentText.ts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  MessageId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TEST_UPLOAD_OWNER } from "../assets/AttachmentUpload.testkit.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";

const dispatchCommand = (command: OrchestrationV2Command, sender = { managesProviders: true }) =>
  ThreadMessageIntake.dispatchCommand(command, sender, TEST_UPLOAD_OWNER);

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-question-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
);

const layerFailingDispatchHandler =
  (captured: OrchestrationV2ServerCommand[]) => (command: OrchestrationV2ServerCommand) => {
    captured.push(command);
    return Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Stop after intake",
      }),
    );
  };

const noPendingRuntimeRequests: ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"] =
  () =>
    Effect.succeed({ runtimeRequests: [] } as unknown as Effect.Success<
      ReturnType<ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"]>
    >);

const layerFailingDispatch = (captured: OrchestrationV2ServerCommand[]) =>
  Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: layerFailingDispatchHandler(captured),
    getThreadRecords: noPendingRuntimeRequests,
  });

it.effect("refuses a Kin chat's file on a client's thread send, by any name", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const kinId = "kin-chat-00000000-0000-4000-8000-0000000000bb";
    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
    yield* fs.writeFile(path.join(config.attachmentsDir, `${kinId}.png`), new Uint8Array([1]));
    const captured: OrchestrationV2ServerCommand[] = [];
    for (const name of [kinId, kinId.toUpperCase()]) {
      const attachment = {
        type: "image" as const,
        id: ChatAttachmentId.make(name),
        name: "whiteboard.png",
        mimeType: "image/png",
        sizeBytes: 1,
      };
      const commands: ReadonlyArray<OrchestrationV2Command> = [
        {
          type: "message.dispatch",
          commandId: CommandId.make(`send-kin-${name}`),
          threadId: ThreadId.make("thread-kin"),
          messageId: MessageId.make(`message-kin-${name}`),
          text: "Look",
          attachments: [attachment],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        },
        {
          type: "runtime-request.respond",
          commandId: CommandId.make(`answer-kin-${name}`),
          threadId: ThreadId.make("thread-kin"),
          requestId: RuntimeRequestId.make("request-kin"),
          answers: { q: ["Look"] },
          attachmentsByQuestionId: { q: [attachment] },
        },
      ];
      for (const command of commands) {
        const result = yield* dispatchCommand(command).pipe(
          Effect.provide(layerFailingDispatch(captured)),
          Effect.flip,
        );
        expect(result._tag).toBe("AttachmentClaimError");
      }
    }
    expect(captured).toEqual([]);
  }).pipe(Effect.provide(layerIntakeTest)),
);
