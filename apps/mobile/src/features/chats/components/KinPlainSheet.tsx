import { useState, type ReactNode } from "react";
import { useWindowDimensions, View } from "react-native";
import { FormSheet } from "react-native-screens";
import { useResolveClassNames } from "uniwind";

/** A grab handle only, sized to its content, for short action sheets. VoiceOver reads `title` as its name. */
export function KinPlainSheet(props: {
  readonly title: string;
  readonly children: ReactNode;
  readonly onClose: () => void;
  readonly dismissDisabled?: boolean;
}) {
  const containerStyle = useResolveClassNames("bg-sheet");
  const [contentHeight, setContentHeight] = useState(0);
  const windowHeight = useWindowDimensions().height;
  // iOS sizes the sheet from its measured content; fitToContents isn't wired up on iOS.
  const fit = contentHeight === 0 ? 0.5 : Math.min(1, contentHeight / windowHeight);
  return (
    <FormSheet
      isOpen
      detents={[fit]}
      prefersGrabberVisible
      preventNativeDismiss={props.dismissDisabled}
      nativeContainerStyle={containerStyle}
      onDismiss={props.onClose}
      onNativeDismiss={props.onClose}
    >
      <View
        collapsable={false}
        accessibilityLabel={props.title}
        className="bg-sheet"
        onLayout={(event) => setContentHeight(Math.ceil(event.nativeEvent.layout.height))}
      >
        {props.children}
      </View>
    </FormSheet>
  );
}
