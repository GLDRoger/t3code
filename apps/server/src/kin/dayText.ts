import * as DateTime from "effect/DateTime";

import { DAY_MS } from "./durations.ts";

export const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
export const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
export const addDays = (day: string, days: number) =>
  DateTime.formatIsoDate(DateTime.makeUnsafe(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS));
