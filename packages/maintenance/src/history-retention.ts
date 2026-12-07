/** Retention window names owned by Maintenance policy. */
export type HistoryRetentionWindow = "renewal" | "operational" | "ticket";

/** Owns the age policy used when maintenance considers pruning persisted history. */
export class HistoryRetentionPolicy
{
    /** Milliseconds in one retention-policy day. */
    private readonly dayMs: number = 86_400_000;

    /**
     * Returns the exclusive cutoff for one history category.
     * @param window - Retention category.
     * @param now - Current controller time in epoch milliseconds.
     * @returns Records older than this timestamp may be considered for pruning.
     */
    public cutoff(window: HistoryRetentionWindow, now: number): number
    {
        const days: number = window === "renewal" ? 7 : window === "operational" ? 30 : 180;
        return now - days * this.dayMs;
    }

    /**
     * Determines whether a record is older than its policy cutoff.
     * @param window - Retention category.
     * @param occurredAtMs - Record timestamp.
     * @param now - Current controller time in epoch milliseconds.
     * @returns Whether the record is outside its retention window.
     */
    public isExpired(window: HistoryRetentionWindow, occurredAtMs: number, now: number): boolean
    {
        return occurredAtMs < this.cutoff(window, now);
    }
}
