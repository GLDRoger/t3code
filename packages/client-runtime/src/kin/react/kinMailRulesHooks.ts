import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  KinAgentId,
  KinLeadsListResult,
  KinMailRule,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { kinListSend } from "../kinLists.ts";
import {
  kinMailRulePermissions,
  kinMailRuleResumeSend,
  type KinMailRuleLead,
} from "../kinMailRules.ts";
import type { KinScreenTarget } from "../kinScreenReads.ts";
import type { KinHookApp } from "./kinHookApp.ts";

const NO_LEADS: Atom.Atom<AsyncResult.AsyncResult<KinLeadsListResult, unknown>> = Atom.make(
  AsyncResult.initial(),
);

export function makeKinMailRulesHooks<R, ER>(app: KinHookApp<R, ER>) {
  const { kinClient, useAtomCommand, kinHostConnected, newId } = app;

  function useMailRulePermissions(environmentId: EnvironmentId) {
    const list = useAtomValue(kinClient.mailRulesList.permissionStateAtom(environmentId));
    const can = kinMailRulePermissions({
      list,
      pause: useAtomValue(kinClient.mailRulePause.permissionAtom(environmentId)),
      resume: useAtomValue(kinClient.mailRuleResume.permissionAtom(environmentId)),
      remove: useAtomValue(kinClient.mailRuleRemove.permissionAtom(environmentId)),
      history: useAtomValue(kinClient.mailRuleHistoryRead.permissionAtom(environmentId)),
      preview: useAtomValue(kinClient.mailRulePreview.permissionAtom(environmentId)),
      runNow: useAtomValue(kinClient.mailRuleRunNow.permissionAtom(environmentId)),
      setLimit: useAtomValue(kinClient.mailRuleSetLimit.permissionAtom(environmentId)),
    });
    return { list, can };
  }

  /** Every lead, retired ones too, for names; only the owner level reads it, as here. */
  function useMailRuleLeads(
    target: KinScreenTarget,
    ready: boolean,
  ): ReadonlyArray<KinMailRuleLead> {
    const result = useAtomValue(ready ? kinClient.agents(target) : NO_LEADS);
    return Option.getOrNull(AsyncResult.value(result))?.leads ?? [];
  }

  function useMailRuleSends({ environmentId, orgId }: KinScreenTarget) {
    const pause = useAtomCommand(kinClient.mailRulePause, { reportFailure: false });
    const remove = useAtomCommand(kinClient.mailRuleRemove, { reportFailure: false });
    const resume = useAtomCommand(kinClient.mailRuleResume, { reportFailure: false });
    const openChat = useAtomCommand(kinClient.chatWithAgent, { reportFailure: false });
    const online = () => kinHostConnected(environmentId);
    return {
      pause: (ruleId: string) =>
        kinListSend({ online, send: () => pause({ environmentId, input: { orgId, ruleId } }) }),
      remove: (ruleId: string) =>
        kinListSend({ online, send: () => remove({ environmentId, input: { orgId, ruleId } }) }),
      resume: (rule: KinMailRule, agentId: KinAgentId) =>
        kinMailRuleResumeSend({
          rule,
          agentId,
          newId,
          online,
          openChat: (input) => openChat({ environmentId, input }),
          resume: (input) => resume({ environmentId, input }),
        }),
    };
  }

  return { useMailRulePermissions, useMailRuleLeads, useMailRuleSends };
}
