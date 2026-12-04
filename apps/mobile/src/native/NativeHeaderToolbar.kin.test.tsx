import type { NativeStackHeaderItem } from "@react-navigation/native-stack";
import { act, Activity } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

type HeaderOptions = {
  title?: string;
  unstable_headerLeftItems?: () => NativeStackHeaderItem[];
  unstable_headerRightItems?: () => NativeStackHeaderItem[];
  unstable_headerToolbarItems?: () => NativeStackHeaderItem[];
};

const harness = vi.hoisted(() => ({
  params: { path: ["first", "guide.pdf"] },
  appliedOptions: {} as HeaderOptions,
  renderedItems: [] as NativeStackHeaderItem[],
  setOptionsCalls: 0,
}));
import { NativeStackScreenOptions } from "./StackHeader";

let root: Root | null = null;

// Native headers retain the actions materialized when navigation applies options. Like React
// Navigation, the header renders again only when the options are no longer shallowly equal.
vi.mock("@react-navigation/native", async () => {
  // vi.mock factories run before the file's imports.
  const { createContext, use } = await vi.importActual<typeof import("react")>("react");
  const navigation = {
    setOptions(options: HeaderOptions) {
      harness.setOptionsCalls += 1;
      const previous: Record<string, unknown> = harness.appliedOptions;
      const next: Record<string, unknown> = { ...previous, ...options };
      harness.appliedOptions = next;
      if (
        Object.keys(next).length === Object.keys(previous).length &&
        Object.keys(next).every((key) => next[key] === previous[key])
      )
        return;
      harness.renderedItems =
        options.unstable_headerLeftItems?.() ??
        options.unstable_headerRightItems?.() ??
        options.unstable_headerToolbarItems?.() ??
        [];
    },
  };
  const navigationContext = createContext<typeof navigation | undefined>(navigation);
  return {
    // Outside a workspace tab slot the header writes to the route's navigation.
    NavigationRouteContext: createContext(undefined),
    NavigationContext: navigationContext,
    useNavigation: () =>
      use(navigationContext) ?? {
        setOptions() {
          throw new Error("Cannot call setOptions outside a screen");
        },
      },
    useRoute: () => ({ key: "file", name: "ThreadFile", params: harness.params }),
  };
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  harness.appliedOptions = {};
  harness.renderedItems = [];
  harness.setOptionsCalls = 0;
  vi.unstubAllGlobals();
});

it("writes a screen's header again when its hidden tab is shown after another tab wrote it", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
  const tabs = (open: "Kin" | "Docs", mounted: ReadonlyArray<"Kin" | "Docs">) =>
    mounted.map((title) => (
      <Activity key={title} mode={title === open ? "visible" : "hidden"}>
        <NativeStackScreenOptions options={{ title }} />
      </Activity>
    ));
  act(() => root!.render(tabs("Kin", ["Kin"])));
  act(() => root!.render(tabs("Docs", ["Kin", "Docs"])));
  expect(harness.appliedOptions.title).toBe("Docs");

  act(() => root!.render(tabs("Kin", ["Kin", "Docs"])));
  expect(harness.appliedOptions.title).toBe("Kin");
});
