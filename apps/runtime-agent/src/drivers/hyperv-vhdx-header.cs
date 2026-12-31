using System;
using System.IO;
using System.Text;

// MS-VHDX 2.2.2. Hyper-V independently checks the on-disk parent locator.
public static class HitchletVhdxHeader {
    public static Guid ReadDataWriteGuid(string path) {
        using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
        using (var reader = new BinaryReader(stream)) {
            if (Encoding.ASCII.GetString(reader.ReadBytes(8)) != "vhdxfile")
                throw new InvalidDataException("hyperv_vhdx_identifier_invalid");
            var first = ReadHeader(reader, 65536);
            var second = ReadHeader(reader, 131072);
            if (first == null && second == null)
                throw new InvalidDataException("hyperv_vhdx_header_invalid");
            if (first != null && second != null && Sequence(first) == Sequence(second))
                throw new InvalidDataException("hyperv_vhdx_header_ambiguous");
            var current = first == null || (second != null && Sequence(second) > Sequence(first))
                ? second : first;
            if (BitConverter.ToUInt16(current, 66) != 1 || ReadGuid(current, 48) != Guid.Empty)
                throw new InvalidDataException("hyperv_vhdx_header_unsealed");
            return ReadGuid(current, 32);
        }
    }

    private static ulong Sequence(byte[] header) { return BitConverter.ToUInt64(header, 8); }

    private static Guid ReadGuid(byte[] header, int offset) {
        var bytes = new byte[16];
        Array.Copy(header, offset, bytes, 0, bytes.Length);
        return new Guid(bytes);
    }

    private static byte[] ReadHeader(BinaryReader reader, long offset) {
        reader.BaseStream.Position = offset;
        var bytes = reader.ReadBytes(4096);
        if (bytes.Length != 4096 || Encoding.ASCII.GetString(bytes, 0, 4) != "head") return null;
        var expected = BitConverter.ToUInt32(bytes, 4);
        Array.Clear(bytes, 4, 4);
        uint crc = 0xffffffff;
        foreach (var value in bytes) {
            crc ^= value;
            for (var i = 0; i < 8; i++) crc = (crc >> 1) ^ ((crc & 1) == 0 ? 0u : 0x82f63b78u);
        }
        return ~crc == expected ? bytes : null;
    }
}
