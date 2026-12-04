import type { ReactNode } from "react";

/** T3's `Table` markup, its first column kept in view while the rest scroll sideways. */
export function KinPinnedTable(props: { readonly children: ReactNode }) {
  return (
    <div data-slot="table-container" className="relative w-full overflow-x-auto">
      <table
        data-slot="table"
        className="w-full caption-bottom text-xs [&_td:first-child]:sticky [&_td:first-child]:start-0 [&_td:first-child]:z-10 [&_td:first-child]:bg-background [&_th:first-child]:sticky [&_th:first-child]:start-0 [&_th:first-child]:z-10 [&_th:first-child]:bg-background"
      >
        {props.children}
      </table>
    </div>
  );
}
