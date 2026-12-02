import type { TextDirection } from "@t3tools/shared/textDirection";
import { textDirection } from "@t3tools/shared/textDirection";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

export function proseDirectionStyle(text: string, setDirection: TextDirection | undefined) {
  const direction = textDirection(text);
  return {
    ...(direction ? { direction, writingDirection: direction } : null),
    textAlign: (direction === "rtl") === (setDirection === "rtl") ? "left" : "right",
  } as const;
}

/** One answer to a question: a bordered row with its label and description, its preview below. */
export function QuestionOptionRow(props: {
  readonly multiSelect: boolean;
  readonly label: string;
  readonly description?: string | undefined;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly setDirection: TextDirection | undefined;
  readonly onPress: () => void;
  readonly preview?: ReactNode;
  /** Draws a radio or checkbox mark before the label. */
  readonly mark?: boolean;
  /** Dims an unpicked row, such as while "none" is the answer. */
  readonly muted?: boolean;
}) {
  const { selected } = props;
  const description = props.description !== props.label ? props.description : undefined;
  return (
    <View className="gap-1.5">
      <Pressable
        accessibilityRole={props.multiSelect ? "checkbox" : "radio"}
        accessibilityState={{ checked: selected, disabled: props.disabled }}
        disabled={props.disabled}
        className={cn(
          "min-h-12 w-full rounded-2xl border px-3.5 py-3",
          selected ? "border-primary bg-primary/10" : "border-border bg-input",
          props.mark && "flex-row items-start gap-3",
          props.muted && !selected && "opacity-50",
        )}
        onPress={props.onPress}
      >
        {props.mark ? (
          <SymbolView
            name={
              selected
                ? props.multiSelect
                  ? "checkmark.circle.fill"
                  : "circle.inset.filled"
                : "circle"
            }
            size={20}
            tintColorClassName={selected ? "accent-primary" : "accent-icon-muted"}
            type="monochrome"
          />
        ) : null}
        <View className="min-w-0 flex-1 gap-0.5">
          <Text
            className={cn(
              "font-t3-bold text-sm",
              selected ? "text-foreground" : "text-foreground-secondary",
            )}
            style={proseDirectionStyle(props.label, props.setDirection)}
          >
            {props.label}
          </Text>
          {description ? (
            <Text
              className="font-sans text-sm leading-5 text-foreground-muted"
              style={proseDirectionStyle(description, props.setDirection)}
            >
              {description}
            </Text>
          ) : null}
        </View>
      </Pressable>
      {props.preview ? <View className="px-3.5">{props.preview}</View> : null}
    </View>
  );
}
