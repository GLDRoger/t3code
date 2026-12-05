import {
  KIN_TIME_ZONE_NO_MATCH,
  KIN_TIME_ZONE_PLACEHOLDER,
} from "@t3tools/client-runtime/kin/kinTimeZone";
import { kinTimeZoneChoices } from "@t3tools/client-runtime/kin/kinProfiles";
import { useState } from "react";

import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "../components/ui/combobox";

const zoneLabel = (zone: string) => zone.replace(/_/g, " ");

/** A person's time zone, found by typing a city or region and picking from the matches. */
export function KinTimeZoneCombobox(props: {
  readonly id: string;
  readonly value: string;
  readonly onChange: (timeZone: string) => void;
}) {
  const [query, setQuery] = useState("");
  const items = kinTimeZoneChoices(props.value, query);
  return (
    <Combobox
      items={items}
      filteredItems={items}
      filter={null}
      value={props.value === "" ? null : props.value}
      autoHighlight
      itemToStringLabel={zoneLabel}
      onInputValueChange={(text, details) => {
        if (details.reason === "input-change" || details.reason === "input-clear") setQuery(text);
      }}
      onOpenChange={(open) => {
        if (!open) setQuery("");
      }}
      onValueChange={(zone: string | null) => {
        setQuery("");
        props.onChange(zone ?? "");
      }}
    >
      <ComboboxInput
        id={props.id}
        placeholder={KIN_TIME_ZONE_PLACEHOLDER}
        showClear={props.value !== ""}
      />
      <ComboboxPopup>
        <ComboboxEmpty>{KIN_TIME_ZONE_NO_MATCH}</ComboboxEmpty>
        <ComboboxList>
          {(zone: string) => (
            <ComboboxItem key={zone} value={zone}>
              {zoneLabel(zone)}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}
