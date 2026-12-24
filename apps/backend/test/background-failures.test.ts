import { describe, expect, it } from "vitest";
import { backgroundFailureLogFields } from "../src/bootstrap/logging/background-failures.js";

describe("controller background failure logs", () => {
  it("reports nested lease failure names in order and excludes error details", () => {
    const automaticFailure: AggregateError = new AggregateError(
      [new TypeError("private path"), "opaque lease details"],
      "automatic pass details",
    );
    const failure: AggregateError = new AggregateError(
      [
        automaticFailure,
        new RangeError("pending renewal details"),
        new Error("expiry details"),
      ],
      "lane pass details",
    );

    expect(backgroundFailureLogFields("lease", failure)).toEqual({
      kind: "lease",
      errorName: "AggregateError",
      errorNames: ["TypeError", "UnknownError", "RangeError", "Error"],
    });
  });

  it.each(["cache", "integrity"])(
    "keeps individual %s failure types without exposing details",
    (kind) => {
      const failure = new AggregateError([
        new AggregateError([new TypeError("native action details")]),
        new RangeError("ledger write details"),
      ]);
      expect(backgroundFailureLogFields(kind, failure)).toEqual({
        kind,
        errorName: "AggregateError",
        errorNames: ["TypeError", "RangeError"],
      });
    },
  );

  it("keeps existing single-error and other lane log fields", () => {
    const failure: TypeError = new TypeError("single renewal details");
    expect(backgroundFailureLogFields("lease", failure)).toEqual({
      kind: "lease",
      errorName: "TypeError",
    });
    expect(
      backgroundFailureLogFields("cleanup", new AggregateError([failure])),
    ).toEqual({ kind: "cleanup", errorName: "AggregateError" });
  });

  it("preserves the error names from independent image retries without logging provider details", () => {
    const failure: AggregateError = new AggregateError([
      new TypeError("private proof"),
      new RangeError("private input"),
    ]);
    expect(
      backgroundFailureLogFields("image-validation-retry", failure),
    ).toEqual({
      kind: "image-validation-retry",
      errorName: "AggregateError",
      errorNames: ["TypeError", "RangeError"],
    });
  });
});
