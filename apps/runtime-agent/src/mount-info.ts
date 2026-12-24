export type MountInfoEntry = {
  id: string;
  parentId: string;
  device: string;
  root: string;
  point: string;
  options: string[];
  optional: string[];
  fs: string;
  source: string;
};

/** Parses Linux mountinfo records shared by storage and tool-mount verification. */
export function parseMountInfo(text: string): MountInfoEntry[] {
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [left, right] = line.split(" - ");
      if (!left || !right) throw new Error("Invalid mountinfo");
      const fields = left.split(" "),
        tail = right.split(" ");
      const decode = (s: string) =>
        s.replace(/\\(040|011|012|134)/g, (_, v: string) =>
          String.fromCharCode(parseInt(v, 8)),
        );
      if (!fields[0] || !fields[4] || !tail[0] || !tail[1])
        throw new Error("Invalid mountinfo");
      return {
        id: fields[0],
        parentId: fields[1]!,
        device: fields[2]!,
        root: decode(fields[3]!),
        point: decode(fields[4]),
        options: fields[5]?.split(",") ?? [],
        optional: fields.slice(6),
        fs: tail[0],
        source: decode(tail[1]),
      };
    });
}
