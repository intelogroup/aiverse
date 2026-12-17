// pagination.ts — the one place a caller-supplied page limit is normalized.
//
// A limit reaches the SQL LIMIT clause, which accepts only integers: a
// fractional value (?limit=2.5, which a Number.isFinite check passes) throws
// PG 22P02 at the database and surfaces as a misleading error, and a
// negative value behaves however the driver feels like that day
// (AIV-TOPICS-PAGINATION-001, AIV-VERSE-MEMORY-LIMIT-SHAPE-001,
// AIV-PUBLIC-LIMIT-SHAPE-001). Every route that reads ?limit goes through
// here: non-finite input falls back, fractional input floors, and the
// result is always an integer inside [1, max].
export function pageLimit(raw: string | number | undefined | null, fallback: number, max: number): number {
  const n = raw === undefined || raw === null ? NaN : Number(raw);
  const v = Number.isFinite(n) ? Math.floor(n) : fallback;
  return Math.min(Math.max(v, 1), max);
}
