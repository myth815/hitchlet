using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

// The Storage cmdlets expose the GPT partition ID for observation. The
// documented drive-layout API changes it without reformatting the filesystem.
public static class HitchletWorkspaceGpt {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(string path, uint access, uint share,
        IntPtr security, uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DeviceIoControl(SafeFileHandle disk, uint code,
        [In] byte[] input, int inputSize, [Out] byte[] output, int outputSize, out int bytes, IntPtr overlapped);

    public static void SetIdentity(uint number, int partitionNumber, Guid oldDisk, Guid oldPartition,
        Guid diskId, Guid partitionId) {
        const int entries = 48;
        const int entrySize = 144;
        var layout = new byte[entries + 128 * entrySize];
        using (var disk = CreateFile(@"\\.\PhysicalDrive" + number, 0xc0000000, 3,
            IntPtr.Zero, 3, 0, IntPtr.Zero)) {
            int size;
            if (disk.IsInvalid || !DeviceIoControl(disk, 0x00070050, null, 0, layout,
                layout.Length, out size, IntPtr.Zero)) throw new Win32Exception();
            int count = BitConverter.ToInt32(layout, 4);
            if (size < entries || count < 1 || count > 128 || size < entries + count * entrySize ||
                BitConverter.ToInt32(layout, 0) != 1 || ReadGuid(layout, 8) != oldDisk)
                throw new InvalidOperationException("hyperv_workspace_gpt_layout_changed");
            int found = -1;
            for (int i = 0; i < count; i++) {
                int offset = entries + i * entrySize;
                layout[offset + 28] = 0;
                if (BitConverter.ToInt32(layout, offset + 24) != partitionNumber) continue;
                if (found >= 0 || BitConverter.ToInt32(layout, offset) != 1 ||
                    ReadGuid(layout, offset + 48) != oldPartition)
                    throw new InvalidOperationException("hyperv_workspace_gpt_partition_changed");
                found = offset;
            }
            if (found < 0) throw new InvalidOperationException("hyperv_workspace_gpt_partition_missing");
            Array.Copy(diskId.ToByteArray(), 0, layout, 8, 16);
            Array.Copy(partitionId.ToByteArray(), 0, layout, found + 48, 16);
            layout[found + 28] = 1;
            int ignored;
            if (!DeviceIoControl(disk, 0x0007c054, layout, entries + count * entrySize,
                null, 0, out ignored, IntPtr.Zero)) throw new Win32Exception();
            if (!DeviceIoControl(disk, 0x00070140, null, 0, null, 0, out ignored, IntPtr.Zero))
                throw new Win32Exception();
        }
    }

    private static Guid ReadGuid(byte[] source, int offset) {
        var bytes = new byte[16];
        Array.Copy(source, offset, bytes, 0, bytes.Length);
        return new Guid(bytes);
    }
}
