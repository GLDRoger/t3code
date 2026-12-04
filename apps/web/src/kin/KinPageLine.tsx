import type { ComponentProps } from "react";

/** One quiet line across the top of the Kin page, read out politely and never focused. */
export function KinPageLine(props: Omit<ComponentProps<"p">, "className" | "role">) {
  return (
    <p
      role="status"
      className="shrink-0 border-b border-border px-4 py-1.5 text-center text-xs text-muted-foreground"
      {...props}
    />
  );
}
