import { makeKinModelNameHooks } from "@t3tools/client-runtime/kin/react/kinModelNameHooks";

import { serverEnvironment } from "../../../state/server";

export const { useKinModelName } = makeKinModelNameHooks(serverEnvironment);
