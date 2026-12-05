import type { ReactNode } from "react";
import { View } from "react-native";
import { FormSheet } from "react-native-screens";
import { useResolveClassNames } from "uniwind";

import { RoutedFormSheetContext } from "../../../components/ui/RoutedFormSheetContext";

export function KinPlainSheet(props: {
  readonly title: string;
  readonly children: ReactNode;
  readonly onClose: () => void;
  readonly dismissDisabled?: boolean;
}) {
  const containerStyle = useResolveClassNames("bg-header");
  return (
    <FormSheet
      isOpen
      detents="fitToContents"
      prefersGrabberVisible={false}
      preventNativeDismiss={props.dismissDisabled}
      nativeContainerStyle={containerStyle}
      onDismiss={props.onClose}
      onNativeDismiss={props.onClose}
    >
      <RoutedFormSheetContext value={false}>
        <View collapsable={false} accessibilityLabel={props.title} className="bg-header pt-4">
          <View
            pointerEvents="none"
            className="absolute top-1 h-1 w-8 self-center rounded-full bg-header-foreground/40"
          />
          {props.children}
        </View>
      </RoutedFormSheetContext>
    </FormSheet>
  );
}
