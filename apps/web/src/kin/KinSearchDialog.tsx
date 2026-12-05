import { useKinViewerScope } from "./useKinOwnerLevel";
import {
  KIN_SEARCH,
  kinSearchHint,
  kinSearchHit,
  kinSearchPlaceholder,
  type KinSearchHitView,
} from "@t3tools/client-runtime/kin/kinDocs";
import { useId, useRef, type KeyboardEvent } from "react";

import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Switch } from "../components/ui/switch";
import { KinSearchHits } from "./KinDocsList";
import { KinWorkNotice } from "./KinWorkParts";
import { useKinSearch } from "./useKinDocs";
import type { KinWorkTarget } from "./useKinWork";
import { useKinShell } from "./useKinShell";

/** One search box over tasks, clients, contacts, projects, docs, money and, for the owner level, memory. */
export function KinSearchDialog(
  props: KinWorkTarget & {
    readonly onOpen: (hit: KinSearchHitView) => void;
    readonly onClose: () => void;
  },
) {
  const { state, search } = useKinSearch(props, null);
  const scope = useKinViewerScope(props.environmentId);
  const shell = useKinShell(props.environmentId);
  const placeholder = kinSearchPlaceholder(shell);
  const closedId = useId();
  const resultsRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Enter in the box opens the first result; the arrows move focus through the result buttons,
  // where Enter is the button's own click.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    const fromBox = event.target === inputRef.current;
    const first = state.hits?.[0];
    const text = state.text.trim();
    if (event.key === "Enter" && fromBox && text !== "") {
      event.preventDefault();
      // Results still on screen from the words before these are not what Enter was pressed on.
      if (first !== undefined && state.answered === text) props.onOpen(kinSearchHit(first, shell));
      return;
    }
    const rows = Array.from(resultsRef.current?.querySelectorAll("button") ?? []);
    const at = rows.findIndex((row) => row === event.target);
    const typing =
      (event.key.length === 1 || event.key === "Backspace") &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey;
    // Typing on a result goes on in the box: focus moves before the browser enters the key.
    if (typing && at !== -1) return inputRef.current?.focus();
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (!fromBox && at === -1) return;
    event.preventDefault();
    const next = event.key === "ArrowDown" ? Math.min(at + 1, rows.length - 1) : at - 1;
    (next < 0 ? inputRef.current : rows[next])?.focus();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{KIN_SEARCH.title}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex min-h-64 flex-col gap-3" onKeyDown={onKeyDown}>
            <Input
              ref={inputRef}
              type="search"
              autoFocus
              autoComplete="off"
              aria-label={placeholder}
              placeholder={placeholder}
              value={state.text}
              onChange={(event) => search.setText(event.currentTarget.value)}
            />
            <div className="flex items-center gap-2">
              <Switch id={closedId} checked={state.closed} onCheckedChange={search.setClosed} />
              <Label htmlFor={closedId}>{KIN_SEARCH.includeClosed}</Label>
            </div>
            {state.text.trim() === "" ? (
              <KinWorkNotice {...kinSearchHint(scope, shell)} />
            ) : (
              <div ref={resultsRef} className="contents">
                <KinSearchHits
                  state={state}
                  scope={scope}
                  shell={shell}
                  onRetry={search.retry}
                  onOpen={props.onOpen}
                />
              </div>
            )}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
