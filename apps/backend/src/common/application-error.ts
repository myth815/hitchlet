export * from "@hitchlet/contracts/application-errors";

export class AuthFailure extends Error {
  constructor(readonly code: "unauthenticated" | "forbidden" | "csrf_failed") {
    super(code);
  }
}
