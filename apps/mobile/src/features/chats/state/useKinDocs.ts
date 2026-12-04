import { makeKinDocsHooks } from "@t3tools/client-runtime/kin/react/kinDocsHooks";

import { kinHookApp } from "./kinHookApp";
import { useKinOpenChat } from "./useKinOpenChat";
import { useKinPagedList } from "./useKinWork";

export const {
  useKinDocLabelAction,
  useKinDocsLive,
  useKinDocsList,
  useKinDocsUnder,
  useKinWhatWeSell,
  useKinWhatWeSellAnswer,
  useKinDocsCounts,
  useKinWhatWeSellStart,
  useKinDoc,
  useKinDocHistory,
  useKinSearch,
} = makeKinDocsHooks(kinHookApp, { useKinOpenChat, useKinPagedList });
