/** Runs an asynchronous native read and supplies the number of reads it can advance. */
export interface ObservationExecution {
  readonly capacity: number;
  run<T>(observe: () => Promise<T>): Promise<T>;
}
