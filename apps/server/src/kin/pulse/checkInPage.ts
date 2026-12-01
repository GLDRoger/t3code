export const CHECK_IN_PAGE_SQL = `(json_extract(e.json, '$.checkIn.brings') = 'day_ahead'
  OR json_extract(e.json, '$.checkIn.figures') = 1)`;

export const CHECK_IN_BRIEF_SQL = `(${CHECK_IN_PAGE_SQL}
  OR json_extract(e.json, '$.checkIn.brings') = 'day_done')`;
