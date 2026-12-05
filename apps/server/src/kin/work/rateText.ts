const RATE = /^(\d+)(?:\.(\d+))?$/u;

export const fixedPointRate = (rate: string, places: 6 | 10) => {
  const match = RATE.exec(rate);
  const fraction = match?.[2] ?? "";
  return match === null || fraction.length > places
    ? undefined
    : BigInt(match[1]! + fraction.padEnd(places, "0"));
};
