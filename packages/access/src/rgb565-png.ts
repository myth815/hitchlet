import { deflateSync } from "node:zlib";

/**
 * Calculates the PNG checksum for a byte sequence.
 * @param bytes - Chunk type followed by chunk data.
 * @returns Unsigned CRC-32 checksum.
 */
function crc32(bytes: Buffer): number
{
    let crc: number = 0xffffffff;
    for (const byte of bytes)
    {
        crc ^= byte;
        for (let bit: number = 0; bit < 8; bit++)
        {
            crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
        }
    }
    return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Encodes a PNG chunk with its length and checksum.
 * @param type - Four-character PNG chunk type.
 * @param data - Raw chunk data.
 * @returns Complete length, type, data, and checksum sequence.
 */
function chunk(type: string, data: Buffer): Buffer
{
    const body: Buffer = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length: Buffer = Buffer.alloc(4);
    const crc: Buffer = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
}

/**
 * Converts a bounded Hyper-V RGB565 little-endian frame into a PNG image.
 * @param raw - RGB565 pixels in little-endian channel order.
 * @param width - Frame width in pixels.
 * @param height - Frame height in pixels.
 * @returns Encoded PNG bytes.
 */
export function rgb565Png(
    raw: Buffer,
    width: number,
    height: number,
): Buffer
{
    if (
        !Number.isInteger(width) ||
        !Number.isInteger(height) ||
        width < 16 ||
        width > 1024 ||
        height < 16 ||
        height > 768 ||
        raw.length !== width * height * 2
    )
    {
        throw new Error("Invalid console frame");
    }
    const scan: Buffer = Buffer.alloc(height * (width * 3 + 1));
    for (let y: number = 0; y < height; y++)
    {
        for (let x: number = 0; x < width; x++)
        {
            const pixel: number = raw.readUInt16LE((y * width + x) * 2);
            const red: number = pixel >>> 11;
            const green: number = (pixel >>> 5) & 63;
            const blue: number = pixel & 31;
            const index: number = y * (width * 3 + 1) + 1 + x * 3;
            scan[index] = (red << 3) | (red >>> 2);
            scan[index + 1] = (green << 2) | (green >>> 4);
            scan[index + 2] = (blue << 3) | (blue >>> 2);
        }
    }
    const header: Buffer = Buffer.alloc(13);
    header.writeUInt32BE(width);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 2;
    return Buffer.concat([
        Buffer.from("89504e470d0a1a0a", "hex"),
        chunk("IHDR", header),
        chunk("IDAT", deflateSync(scan)),
        chunk("IEND", Buffer.alloc(0)),
    ]);
}
