import { KIN_SCROLL_TO_END_LABEL } from "@t3tools/client-runtime/kin/kinChatScreen";
import { GlassView } from "expo-glass-effect";
import Animated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";

import { ControlPill } from "../../../components/ui/ControlPill";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../../native/native-glass";

const ENTERING = FadeIn.duration(160).reduceMotion(ReduceMotion.System);
const EXITING = FadeOut.duration(120).reduceMotion(ReduceMotion.System);

/** The round way down, in the feed's bottom-right corner above the composer, off the page's middle. */
export function KinScrollToEnd(props: {
  readonly colorScheme: "light" | "dark";
  /** How far above the composer's top edge to sit, clear of the working pill's row. */
  readonly lift: number;
  readonly onPress: () => void;
}) {
  return (
    <Animated.View
      entering={ENTERING}
      exiting={EXITING}
      pointerEvents="box-none"
      className="absolute right-3 pb-2"
      style={{ bottom: "100%", marginBottom: props.lift }}
    >
      {NATIVE_LIQUID_GLASS_SUPPORTED ? (
        <GlassView
          colorScheme={props.colorScheme}
          glassEffectStyle="regular"
          isInteractive
          style={{ width: 44, height: 44, borderRadius: 22, overflow: "hidden" }}
        >
          <ControlPill
            accessibilityLabel={KIN_SCROLL_TO_END_LABEL}
            className="h-11 w-11 bg-transparent"
            icon={{ ios: "chevron.down", android: "keyboard_arrow_down" }}
            onPress={props.onPress}
          />
        </GlassView>
      ) : (
        <ControlPill
          accessibilityLabel={KIN_SCROLL_TO_END_LABEL}
          className="h-11 w-11 border border-border bg-glass-fallback shadow-md shadow-black/10"
          icon={{ ios: "chevron.down", android: "keyboard_arrow_down" }}
          onPress={props.onPress}
        />
      )}
    </Animated.View>
  );
}
