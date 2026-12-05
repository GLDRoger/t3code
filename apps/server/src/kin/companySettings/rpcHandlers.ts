import {
  KinChatError,
  KinCompanySettingsRpcs,
  type KinCompanySettingsRead,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as RpcGroup from "effect/rpc/RpcGroup";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { KinIdentity, type PersonIdentity } from "../chat/KinIdentity.ts";
import { KinServer } from "../KinServer.ts";
import * as CompanySettings from "./KinCompanySettings.ts";

const group = RpcGroup.make(...KinCompanySettingsRpcs);
const isChatError = Schema.is(KinChatError);
const unavailable = new KinChatError({
  reason: "unavailable",
  message: "Avalon Flow is unavailable.",
});

export const makeKinCompanySettingsHandlers = Effect.fn("makeKinCompanySettingsHandlers")(
  function* (session: AuthenticatedSession) {
    const kin = yield* Effect.serviceOption(KinServer);
    const services = Option.flatMap(kin, (entry) => entry.services);
    const call = Effect.fn("KinCompanySettings.rpc")(
      function* <E>(
        run: (
          settings: CompanySettings.KinCompanySettings["Service"],
          people: ReadonlyArray<PersonIdentity>,
        ) => Effect.Effect<KinCompanySettingsRead, E>,
      ) {
        if (Option.isNone(services)) return yield* unavailable;
        const identity = Context.get(services.value, KinIdentity);
        const settings = Context.get(services.value, CompanySettings.KinCompanySettings);
        return yield* run(settings, yield* identity.resolve(session)).pipe(
          Effect.provideContext(services.value),
        );
      },
      Effect.mapError((error) => (isChatError(error) ? error : unavailable)),
    );

    return group.of({
      "kin.companySettings.get": ({ orgId }) =>
        call((settings, people) => settings.view(people, orgId)),
      "kin.companySettings.set": (input) => call((settings, people) => settings.set(people, input)),
    });
  },
);
