import { expect, it } from "vitest";
import { parseMountInfo } from "../src/mount-info.js";

it("parses all mountinfo fields including optional propagation markers and escapes", () => {
  expect(
    parseMountInfo(
      "42 7 8:1 /bind\\040root /mnt/shared rw,nosuid shared:9 - ext4 /dev/sda1 ro\n",
    ),
  ).toEqual([
    {
      id: "42",
      parentId: "7",
      device: "8:1",
      root: "/bind root",
      point: "/mnt/shared",
      options: ["rw", "nosuid"],
      optional: ["shared:9"],
      fs: "ext4",
      source: "/dev/sda1",
    },
  ]);
});

it("rejects malformed mountinfo records rather than inventing missing facts", () => {
  expect(parseMountInfo("")).toEqual([]);
  for (const raw of ["1 0 1:2 / / rw - ext4", "missing separator"])
    expect(() => parseMountInfo(raw)).toThrow("Invalid mountinfo");
});
