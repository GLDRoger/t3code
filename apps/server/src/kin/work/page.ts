export const lookaheadPage = <A>(
  rows: ReadonlyArray<A>,
  limit: number,
  cursor: (last: A | undefined) => string | null,
) => {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? cursor(items.at(-1)) : null };
};
