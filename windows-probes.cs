using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

public static class CmsisDapUsb
{
    private const uint PresentUsbEnumerator = 0x101; // CM_GETIDLIST_FILTER_PRESENT | FILTER_ENUMERATOR
    private const uint GenericReadWrite = 0xC0000000;
    private const uint FileFlagOverlapped = 0x40000000;
    private static readonly Guid BulkClass = new Guid("cdb3b5ad-293b-4663-aa36-1aae46463776");
    private static readonly Regex UsbDevice = new Regex(@"^USB\\VID_([0-9a-f]{4})&PID_([0-9a-f]{4})\\([^\\]+)$", RegexOptions.IgnoreCase);
    private static readonly Regex InterfaceNumber = new Regex(@"&MI_([0-9a-f]{2})$", RegexOptions.IgnoreCase);
    private static readonly Dictionary<string, Probe> Cache = new Dictionary<string, Probe>(StringComparer.OrdinalIgnoreCase);

    public sealed class Probe
    {
        public string id { get; set; }
        public string backend { get; set; }
        public string product { get; set; }
        public string manufacturer { get; set; }
        public string serial { get; set; }
        public int? usbInterface { get; set; }
        public bool descriptorRead { get; set; }
    }

    public sealed class Scan
    {
        public string[] usbIds { get; set; }
        public Probe[] interfaces { get; set; }
    }

    public static Scan Read()
    {
        Guid hidClass;
        HidD_GetHidGuid(out hidClass);
        var present = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var probes = new List<Probe>();
        ReadInterfaces(hidClass, "hid", present, probes);
        ReadInterfaces(BulkClass, "usb_bulk", present, probes);
        foreach (string cached in new List<string>(Cache.Keys))
            if (!present.Contains(cached)) Cache.Remove(cached);

        for (int attempt = 0; attempt < 2; attempt++)
        {
            uint count;
            if (CM_Get_Device_ID_List_SizeW(out count, "USB", PresentUsbEnumerator) != 0) break;
            var ids = new char[count];
            if (CM_Get_Device_ID_ListW("USB", ids, count, PresentUsbEnumerator) == 0)
                return new Scan { usbIds = Split(ids), interfaces = probes.ToArray() };
        }
        throw new InvalidOperationException("Unable to read present USB device IDs.");
    }

    private static void ReadInterfaces(Guid type, string backend, HashSet<string> present, List<Probe> probes)
    {
        uint count;
        // An interface can appear between the size and data calls. Retry the enumeration once.
        for (int attempt = 0; attempt < 2; attempt++)
        {
            if (CM_Get_Device_Interface_List_SizeW(out count, ref type, null, 0) != 0) break;
            var data = new char[count];
            if (CM_Get_Device_Interface_ListW(ref type, null, data, count, 0) != 0) continue;
            foreach (string link in Split(data))
            {
                present.Add(link);
                Probe probe;
                if (!Cache.TryGetValue(link, out probe))
                {
                    bool cacheable;
                    probe = ReadInterface(link, backend, out cacheable);
                    if (cacheable) Cache[link] = probe;
                }
                if (probe != null) probes.Add(probe);
            }
            return;
        }
        throw new InvalidOperationException("Unable to enumerate " + backend + " device interfaces.");
    }

    private static Probe ReadInterface(string link, string backend, out bool cacheable)
    {
        cacheable = false;
        string[] parts = link.Split('#');
        if (!link.StartsWith(@"\\?\", StringComparison.Ordinal) || parts.Length < 4) return null;
        string instance = parts[0].Substring(4) + "\\" + parts[1] + "\\" + parts[2];
        string parent = UsbParent(instance);
        if (parent == null) return null;

        var probe = new Probe { id = parent, backend = backend };
        if (backend == "hid")
        {
            using (SafeFileHandle handle = CreateFileW(link, 0, 3, IntPtr.Zero, 3, 0, IntPtr.Zero))
            {
                if (handle.IsInvalid) return null;
                var buffer = new byte[256];
                if (!HidD_GetProductString(handle, buffer, (uint)buffer.Length)) return null;
                cacheable = true;
                probe.descriptorRead = true;
                probe.product = DecodeHid(buffer);
                if (probe.product.IndexOf("CMSIS-DAP", StringComparison.OrdinalIgnoreCase) < 0) return null;
                if (HidD_GetManufacturerString(handle, buffer, (uint)buffer.Length)) probe.manufacturer = DecodeHid(buffer);
                if (HidD_GetSerialNumberString(handle, buffer, (uint)buffer.Length)) probe.serial = DecodeHid(buffer);
            }
        }
        else
        {
            Match index = InterfaceNumber.Match(parts[1]);
            if (index.Success) probe.usbInterface = int.Parse(index.Groups[1].Value, NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            using (SafeFileHandle handle = CreateFileW(link, GenericReadWrite, 3, IntPtr.Zero, 3, FileFlagOverlapped, IntPtr.Zero))
            {
                IntPtr usb;
                // The CMSIS-DAP interface GUID still identifies the device if another program has it open.
                if (handle.IsInvalid || !WinUsb_Initialize(handle, out usb)) return probe;
                try
                {
                    byte[] device = Descriptor(usb, 1, 0, 0);
                    byte[] languages = Descriptor(usb, 3, 0, 0);
                    if (device.Length < 18) return probe;
                    ushort language = languages.Length >= 4 ? BitConverter.ToUInt16(languages, 2) : (ushort)0x0409;
                    probe.manufacturer = UsbString(usb, device[14], language);
                    probe.product = UsbString(usb, device[15], language);
                    probe.serial = UsbString(usb, device[16], language);
                    byte[] usbInterface = new byte[9];
                    if (WinUsb_QueryInterfaceSettings(usb, 0, usbInterface)) probe.usbInterface = usbInterface[2];
                    probe.descriptorRead = true;
                    cacheable = true;
                }
                finally { WinUsb_Free(usb); }
            }
        }
        return probe;
    }

    private static string UsbParent(string instance)
    {
        uint node;
        if (CM_Locate_DevNodeW(out node, instance, 0) != 0) return null;
        var id = new StringBuilder(512);
        for (int depth = 0; depth < 8; depth++)
        {
            if (CM_Get_Device_IDW(node, id, (uint)id.Capacity, 0) != 0) return null;
            string value = id.ToString();
            if (UsbDevice.IsMatch(value)) return value;
            if (CM_Get_Parent(out node, node, 0) != 0) return null;
        }
        return null;
    }

    private static string[] Split(char[] value) { return new string(value).Split(new[] { '\0' }, StringSplitOptions.RemoveEmptyEntries); }
    private static string DecodeHid(byte[] bytes) { return Encoding.Unicode.GetString(bytes).Split('\0')[0]; }

    private static byte[] Descriptor(IntPtr usb, byte type, byte index, ushort lang)
    {
        var buffer = new byte[256];
        uint received;
        if (!WinUsb_GetDescriptor(usb, type, index, lang, buffer, (uint)buffer.Length, out received)) return new byte[0];
        Array.Resize(ref buffer, (int)received);
        return buffer;
    }

    private static string UsbString(IntPtr usb, byte index, ushort language)
    {
        if (index == 0) return null;
        byte[] value = Descriptor(usb, 3, index, language);
        if (value.Length < 2 || value[1] != 3) return null;
        int end = Math.Min(value.Length, (int)value[0]);
        return end > 2 ? Encoding.Unicode.GetString(value, 2, (end - 2) & ~1) : null;
    }

    [DllImport("hid.dll")] private static extern void HidD_GetHidGuid(out Guid guid);
    [DllImport("hid.dll")] [return: MarshalAs(UnmanagedType.U1)] private static extern bool HidD_GetProductString(SafeFileHandle handle, [Out] byte[] buffer, uint size);
    [DllImport("hid.dll")] [return: MarshalAs(UnmanagedType.U1)] private static extern bool HidD_GetManufacturerString(SafeFileHandle handle, [Out] byte[] buffer, uint size);
    [DllImport("hid.dll")] [return: MarshalAs(UnmanagedType.U1)] private static extern bool HidD_GetSerialNumberString(SafeFileHandle handle, [Out] byte[] buffer, uint size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint mode, uint flags, IntPtr template);
    [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] private static extern uint CM_Get_Device_ID_List_SizeW(out uint size, string filter, uint flags);
    [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] private static extern uint CM_Get_Device_ID_ListW(string filter, [Out] char[] value, uint size, uint flags);
    [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] private static extern uint CM_Get_Device_Interface_List_SizeW(out uint size, ref Guid type, string instance, uint flags);
    [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] private static extern uint CM_Get_Device_Interface_ListW(ref Guid type, string instance, [Out] char[] buffer, uint size, uint flags);
    [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] private static extern uint CM_Locate_DevNodeW(out uint node, string id, uint flags);
    [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] private static extern uint CM_Get_Device_IDW(uint node, StringBuilder buffer, uint size, uint flags);
    [DllImport("cfgmgr32.dll")] private static extern uint CM_Get_Parent(out uint parent, uint node, uint flags);
    [DllImport("winusb.dll")] private static extern bool WinUsb_Initialize(SafeFileHandle handle, out IntPtr usb);
    [DllImport("winusb.dll")] private static extern bool WinUsb_Free(IntPtr usb);
    [DllImport("winusb.dll")] private static extern bool WinUsb_GetDescriptor(IntPtr usb, byte type, byte index, ushort lang, [Out] byte[] buffer, uint length, out uint received);
    [DllImport("winusb.dll")] private static extern bool WinUsb_QueryInterfaceSettings(IntPtr usb, byte index, [Out] byte[] descriptor);
}
