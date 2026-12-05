import { View } from "react-native";

import { AppText } from "../../../components/ui/AppText";
import { cn } from "../../../lib/cn";

const KIN_STATUS_CHIP_TONES = {
  success: { bg: "bg-adaptive-emerald-500-a12-a16", text: "text-adaptive-emerald-700-300" },
  warning: { bg: "bg-warning", text: "text-warning-foreground" },
  secondary: { bg: "bg-adaptive-neutral-500-a10-a16", text: "text-adaptive-zinc-600-300" },
} as const;

/** A state word on a tinted pill, laid out like T3's small `Chip`. */
export function KinStatusChip(props: {
  readonly tone: keyof typeof KIN_STATUS_CHIP_TONES;
  readonly label: string;
}) {
  const tone = KIN_STATUS_CHIP_TONES[props.tone];
  return (
    <View className={cn("flex-row items-center gap-1.5 rounded-2xl px-3 py-1", tone.bg)}>
      <AppText textRole="caption" className={cn("shrink font-t3-medium", tone.text)}>
        {props.label}
      </AppText>
    </View>
  );
}
