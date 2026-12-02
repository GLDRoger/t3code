import type { ScopedThreadRef } from "@t3tools/contracts";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { textDirection } from "~/textDirection";
import { cn } from "~/lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import { InlineButton } from "../ui/button";
import { CheckboxMark } from "../ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Kbd } from "../ui/kbd";

export interface QuestionOption {
  readonly label: string;
  readonly value?: string | undefined;
  readonly description?: string | undefined;
  readonly preview?: string | undefined;
}

/**
 * A question's option rows: radio or checkbox, label, description, number key, and the preview
 * outside the button. The options default to upstream's look; the folds and None row are opt-in.
 */
export function QuestionOptions(props: {
  readonly question: {
    readonly id: string;
    readonly multiSelect?: boolean | undefined;
    readonly options: ReadonlyArray<QuestionOption>;
  };
  readonly selected: ReadonlyArray<boolean>;
  readonly disabled: boolean;
  readonly textAlign: string;
  readonly cwd: string | undefined;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly onSelect: (optionValue: string) => void;
  /** Previews start folded behind a toggle with these words. */
  readonly foldPreviews?: { readonly show: string; readonly hide: string } | undefined;
  /** Rows past `after` fold behind a toggle until opened or one of them is picked. */
  readonly foldRows?:
    | { readonly after: number; readonly more: (count: number) => string }
    | undefined;
  /** A last row, key 0, for picking none of the options; the others dim while it is on. */
  readonly noneRow?:
    | { readonly label: string; readonly selected: boolean; readonly onSelect: () => void }
    | undefined;
}) {
  const { question, disabled, textAlign, foldRows, noneRow } = props;
  const [showAll, setShowAll] = useState(false);
  const hidden = question.options.filter(
    (_option, index) =>
      foldRows !== undefined && !showAll && index >= foldRows.after && !props.selected[index],
  );
  const rowClass = (isSelected: boolean) =>
    cn(
      textAlign,
      "group flex w-full items-start gap-2.5 rounded-md bg-transparent py-1.5 ps-2 sm:ps-1.5 outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25",
      isSelected ? "text-foreground" : "text-foreground/70 hover:bg-muted/30",
      disabled && "opacity-50 cursor-not-allowed",
      !disabled && "cursor-pointer",
    );
  const rows = question.options.map((option, index) => {
    const optionValue = option.value ?? option.label;
    if (hidden.includes(option)) return null;
    const isSelected = props.selected[index] === true;
    // The h-5 slots match the label's line box, so the indicator and shortcut stay on its first line.
    const content = (
      <>
        <span className="pointer-events-none flex h-5 shrink-0 items-center">
          {question.multiSelect ? (
            <CheckboxMark checked={isSelected} variant="contrast" />
          ) : (
            <OptionRadio checked={isSelected} />
          )}
        </span>
        <div className="min-w-0 flex-1 flex flex-col gap-0.5">
          <span className="text-sm font-medium" dir={textDirection(option.label)}>
            {option.label}
          </span>
          {option.description && option.description !== option.label ? (
            <span className="text-secondary-label text-2xs" dir={textDirection(option.description)}>
              {option.description}
            </span>
          ) : null}
        </div>
        {index < 9 ? <OptionKey digit={index + 1} /> : null}
      </>
    );
    // The preview sits outside the button: it can hold links, and a click on a single-select option advances.
    return (
      <div key={`${question.id}:${optionValue}`}>
        <button
          type="button"
          aria-pressed={isSelected}
          disabled={disabled}
          onClick={() => {
            props.onSelect(optionValue);
          }}
          className={rowClass(isSelected)}
        >
          {content}
        </button>
        {!option.preview ? null : props.foldPreviews ? (
          <FoldedPreview
            text={option.preview}
            words={props.foldPreviews}
            cwd={props.cwd}
            threadRef={props.threadRef}
          />
        ) : (
          <ChatMarkdown
            text={option.preview}
            cwd={props.cwd}
            threadRef={props.threadRef}
            lineBreaks
            className="ps-9 pe-2 pb-1.5 text-xs text-foreground/70 sm:ps-8"
          />
        )}
      </div>
    );
  });
  const more =
    hidden.length === 0 || foldRows === undefined ? null : (
      <div className="ps-9 py-1 text-xs sm:ps-8">
        <InlineButton tone="muted" onClick={() => setShowAll(true)}>
          <ChevronDownIcon aria-hidden className="size-3.5" />
          {foldRows.more(hidden.length)}
        </InlineButton>
      </div>
    );
  if (noneRow === undefined)
    return (
      <>
        {rows}
        {more}
      </>
    );
  return (
    <>
      <div className={cn(noneRow.selected && "opacity-60")}>
        {rows}
        {more}
      </div>
      <div className="ms-9 border-t border-border sm:ms-8" />
      <button
        type="button"
        aria-pressed={noneRow.selected}
        disabled={disabled}
        onClick={noneRow.onSelect}
        className={rowClass(noneRow.selected)}
      >
        <span className="pointer-events-none flex h-5 shrink-0 items-center">
          <CheckboxMark checked={noneRow.selected} variant="contrast" />
        </span>
        <span className="min-w-0 flex-1 text-sm font-medium">{noneRow.label}</span>
        <OptionKey digit={0} />
      </button>
    </>
  );
}

function OptionKey(props: { readonly digit: number }) {
  return (
    <span className="flex h-5 w-7 shrink-0 items-center justify-center sm:w-6">
      <Kbd>{props.digit}</Kbd>
    </span>
  );
}

function FoldedPreview(props: {
  readonly text: string;
  readonly words: { readonly show: string; readonly hide: string };
  readonly cwd: string | undefined;
  readonly threadRef: ScopedThreadRef | undefined;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="ps-9 pe-2 pb-1.5 text-xs sm:ps-8">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger render={<InlineButton tone="muted" />}>
          {open ? (
            <ChevronDownIcon aria-hidden className="size-3.5" />
          ) : (
            <ChevronRightIcon aria-hidden className="size-3.5" />
          )}
          {open ? props.words.hide : props.words.show}
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <ChatMarkdown
            text={props.text}
            cwd={props.cwd}
            threadRef={props.threadRef}
            lineBreaks
            className="mt-1.5 rounded-lg border border-border bg-muted/40 px-3 py-2 text-foreground/80"
          />
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}

// Drawn with ui/radio-group's look instead of using its Radio: Radio only checks inside a
// RadioGroup, whose arrow keys select options and would trip the single-select auto-advance.
function OptionRadio({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex size-4.5 shrink-0 items-center justify-center rounded-full border border-foreground/55 bg-background not-dark:bg-clip-padding sm:size-4 dark:bg-input/32",
        checked ? "shadow-none" : "shadow-xs/5",
      )}
    >
      {checked ? (
        <span className="-inset-px absolute flex items-center justify-center rounded-full bg-primary before:size-2 before:rounded-full before:bg-primary-foreground sm:before:size-1.5" />
      ) : null}
    </span>
  );
}
