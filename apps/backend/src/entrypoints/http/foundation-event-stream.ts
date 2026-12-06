import type { ServerResponse } from "node:http";
import type { IDisposable } from "@differentiableai/foundation/atom";
import { DisposableGroup } from "@differentiableai/foundation/lifecycle";

/** Owns the drain listeners and poll timers for one HTTP event stream. */
export class FoundationEventStream implements IDisposable
{
    /** Outstanding waits owned by this response. */
    private readonly pending: DisposableGroup = new DisposableGroup();

    /** Whether polling may continue after a wait completes. */
    private open: boolean = true;

    /**
     * Creates an event stream around the original HTTP response.
     * @param response - Response whose writes and close events drive the waits.
     */
    public constructor(private readonly response: ServerResponse)
    {
    }

    /**
     * Checks whether the response can still accept frames.
     * @returns Whether the stream is open for writing and polling.
     */
    public get isOpen(): boolean
    {
        return this.open && !this.response.destroyed && !this.response.writableEnded;
    }

    /**
     * Writes one complete frame and waits for the response to drain if needed.
     * @param frame - Encoded SSE frame to write.
     * @returns Whether the stream can accept the next frame.
     */
    public async write(frame: string): Promise<boolean>
    {
        if (!this.isOpen)
        {
            return false;
        }
        if (this.response.write(frame))
        {
            return true;
        }

        const stream: FoundationEventStream = this;
        return new Promise<boolean>(waitForDrain);

        /**
         * Registers a blocked writer until drain, response close, or controller shutdown.
         * @param resolve - Receives the current state of the stream when the wait ends.
         */
        function waitForDrain(resolve: (isOpen: boolean) => void): void
        {
            const writer: IDisposable = { dispose: onClose };
            stream.response.once("drain", onDrain);
            stream.response.once("close", onClose);
            stream.pending.add(writer);

            /**
             * Detaches the writer and releases its pending response.
             * @param written - Whether the stream remained open when it drained.
             */
            function finish(written: boolean): void
            {
                stream.pending.remove(writer);
                stream.response.off("drain", onDrain);
                stream.response.off("close", onClose);
                resolve(written);
            }

            /**
             * Resumes the writer when the socket accepts more bytes.
             */
            function onDrain(): void
            {
                finish(stream.isOpen);
            }

            /**
             * Ends a blocked write when the connection closes.
             */
            function onClose(): void
            {
                finish(false);
            }
        }
    }

    /**
     * Waits before polling again and wakes immediately when the stream closes.
     * @param milliseconds - Delay before the next poll.
     */
    public async wait(milliseconds: number): Promise<void>
    {
        if (!this.isOpen)
        {
            return;
        }

        const stream: FoundationEventStream = this;
        await new Promise<void>(waitForPoll);

        /**
         * Owns one timer and its matching response listener while waiting.
         * @param resolve - Resumes the polling loop when the wait ends.
         */
        function waitForPoll(resolve: () => void): void
        {
            const timer: ReturnType<typeof setTimeout> = setTimeout(done, milliseconds);
            const waiting: IDisposable = { dispose: done };
            stream.response.once("close", done);
            stream.pending.add(waiting);

            /**
             * Releases the timer and its response listener before resuming the poll.
             */
            function done(): void
            {
                stream.pending.remove(waiting);
                clearTimeout(timer);
                stream.response.off("close", done);
                resolve();
            }
        }
    }

    /**
     * Wakes every pending operation on close or shutdown. Repeated calls are safe.
     */
    public dispose(): void
    {
        this.open = false;
        this.pending.dispose();
    }
}
