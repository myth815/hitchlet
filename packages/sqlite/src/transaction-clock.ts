/** Samples Unix milliseconds on the SQLite connection executing the statement. */
export const sqliteCurrentTimeMs = `(
  CAST(strftime('%s','now') AS INTEGER) * 1000
  + CAST(substr(strftime('%f','now'),4,3) AS INTEGER)
)`;
