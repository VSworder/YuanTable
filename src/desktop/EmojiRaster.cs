using System.Runtime.InteropServices;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace YuanTable;

// A single grapheme, shaped by DirectWrite and painted on a transparent WIC
// surface. No on-screen HWND, GDI font selection, or external image resource.
internal static class EmojiRaster
{
    private static readonly Guid WicClass = new("cacaf262-9370-4615-a13b-9f5539da4c0a");
    private static readonly Guid WicFactory = new("ec5ec8a9-c395-4314-9c77-54d7a935ff70");
    private static readonly Guid Pbgra = new("6fddc324-4e03-4bfe-b185-3d77768dc910");
    private static readonly Guid DrawFactory = new("06152247-6f50-465a-9245-118bfd3b6007");
    private static readonly Guid WriteFactory = new("b859ee5a-d838-4b5b-a2e8-1adc7d93db48");

    [DllImport("ole32.dll", ExactSpelling = true)]
    private static extern int CoCreateInstance(in Guid cls, nint outer, int context, in Guid iid, out nint factory);
    [DllImport("d2d1.dll", ExactSpelling = true)]
    private static extern int D2D1CreateFactory(int type, in Guid iid, nint options, out nint factory);
    [DllImport("dwrite.dll", ExactSpelling = true)]
    private static extern int DWriteCreateFactory(int type, in Guid iid, out nint factory);

    // Creating the first render target of a factory initializes the software
    // renderer. Share only the multithreaded factory, never drawing state.
    private sealed class DrawingFactory : Microsoft.Win32.SafeHandles.SafeHandleZeroOrMinusOneIsInvalid
    {
        internal DrawingFactory() : base(true)
        {
            Check(D2D1CreateFactory(1, DrawFactory, 0, out var factory));
            SetHandle(factory);
        }

        protected override bool ReleaseHandle() { Marshal.Release(handle); return true; }
    }
    private static readonly Lazy<DrawingFactory> Drawing = new(() => new DrawingFactory());

    // COM slots from Windows SDK wincodec.h, d2d1.h and dwrite.h, including
    // inherited methods. Each pointer belongs to the interface requested above.
    private static T Method<T>(nint self, int slot) where T : Delegate =>
        Marshal.GetDelegateForFunctionPointer<T>(Marshal.ReadIntPtr(Marshal.ReadIntPtr(self), slot * IntPtr.Size));

    [StructLayout(LayoutKind.Sequential)]
    private record struct TargetOptions(int Type, int Format, int Alpha, float DpiX, float DpiY, int Usage, int Level);
    [StructLayout(LayoutKind.Sequential)]
    private record struct ColorF(float R, float G, float B, float A);
    [StructLayout(LayoutKind.Sequential)]
    private record struct PointF(float X, float Y);
    private delegate int CreateBitmap(nint self, int w, int h, in Guid format, int cache, out nint bitmap);
    private delegate int CreateWicBitmapRenderTarget(nint self, nint bitmap, in TargetOptions options, out nint target);
    private delegate int CreateSolidColorBrush(nint self, in ColorF color, nint options, out nint brush);
    private delegate int CreateTextFormat(nint self, [MarshalAs(UnmanagedType.LPWStr)] string family,
        nint fonts, int weight, int style, int stretch, float size, [MarshalAs(UnmanagedType.LPWStr)] string locale,
        out nint format);
    private delegate int SetFormat(nint self, int value);
    private delegate int CreateTextLayout(nint self, [MarshalAs(UnmanagedType.LPWStr)] string text,
        int length, nint format, float maxWidth, float maxHeight, out nint layout);
    [StructLayout(LayoutKind.Sequential)]
    private record struct ClusterMetrics(float Width, ushort Length, ushort Flags);
    private delegate int GetClusterMetrics(nint self, out ClusterMetrics metrics, int capacity, out int count);
    private delegate void BeginDraw(nint self);
    private delegate void Clear(nint self, nint color);
    private delegate void DrawTextLayout(nint self, PointF origin, nint layout, nint brush, int options);
    private delegate int EndDraw(nint self, nint tag1, nint tag2);
    private delegate int CopyPixels(nint self, nint rect, int stride, int size, [Out] byte[] pixels);

    internal static BitmapSource? Render(string cluster, int pixelSize)
    {
        if (pixelSize is < 1 or > 1024) throw new ArgumentOutOfRangeException(nameof(pixelSize));
        if (string.IsNullOrEmpty(cluster)) return null;
        int n = pixelSize;
        byte[] pixels;
        nint wic = 0, write = 0, bitmap = 0, target = 0, brush = 0, format = 0, layout = 0;
        try
        {
            Check(DWriteCreateFactory(0, WriteFactory, out write));
            Check(Method<CreateTextFormat>(write, 15)(write, "Segoe UI Emoji", 0, 400, 0, 5, n * .8f, "en-us", out format));
            Check(Method<SetFormat>(format, 3)(format, 2)); // text center
            Check(Method<SetFormat>(format, 4)(format, 2)); // paragraph center
            Check(Method<SetFormat>(format, 5)(format, 1)); // no wrapping
            Check(Method<CreateTextLayout>(write, 18)(write, cluster, cluster.Length, format, n, n, out layout));

            // Segoe UI Emoji may not have this ZWJ sequence or flag. Reject
            // multiple shaped clusters instead of cropping them to one cell.
            int result = Method<GetClusterMetrics>(layout, 62)(layout, out var metrics, 1, out int count);
            if (result == unchecked((int)0x8007007A)) return null; // insufficient buffer
            Check(result);
            if (count != 1 || metrics.Length != cluster.Length) return null;

            var d2d = Drawing.Value.DangerousGetHandle();
            Check(CoCreateInstance(WicClass, 0, 1, WicFactory, out wic));
            Check(Method<CreateBitmap>(wic, 17)(wic, n, n, Pbgra, 2, out bitmap));
            // Software, DXGI_FORMAT_B8G8R8A8_UNORM, premultiplied alpha.
            var opts = new TargetOptions(1, 87, 1, 96, 96, 0, 0);
            Check(Method<CreateWicBitmapRenderTarget>(d2d, 13)(d2d, bitmap, opts, out target));
            Check(Method<CreateSolidColorBrush>(target, 8)(target, new ColorF(1, 1, 1, 1), 0, out brush));
            Method<BeginDraw>(target, 48)(target);
            Method<Clear>(target, 47)(target, 0);
            Method<DrawTextLayout>(target, 28)(target, default, layout, brush, 4); // ENABLE_COLOR_FONT
            Check(Method<EndDraw>(target, 49)(target, 0, 0));
            pixels = new byte[n * n * 4];
            Check(Method<CopyPixels>(bitmap, 7)(bitmap, 0, n * 4, pixels.Length, pixels));
        }
        finally
        {
            Release(layout); Release(format); Release(brush); Release(target);
            Release(bitmap); Release(write); Release(wic);
        }
        return CenterColorGlyph(pixels, n);
    }

    private static BitmapSource? CenterColorGlyph(byte[] pixels, int n)
    {
        // A missing glyph or plain text fallback inherits the white brush.
        // Discard monochrome output so WPF can keep the original text.
        bool colored = false;
        int left = n, right = 0, top = n, bottom = 0;
        for (int i = 0; i < pixels.Length; i += 4)
        {
            if (pixels[i + 3] == 0) continue;
            colored |= pixels[i] != pixels[i + 1] || pixels[i] != pixels[i + 2];
            int x = i / 4 % n, y = i / 4 / n;
            left = Math.Min(left, x);
            right = Math.Max(right, x);
            top = Math.Min(top, y);
            bottom = y;
        }
        if (!colored) return null;

        // Center the visible ink, independent of the font's baseline.
        int w = right - left + 1, h = bottom - top + 1;
        int origin = (n - h) / 2 * n + (n - w) / 2;
        var centered = new byte[pixels.Length];
        for (int row = 0; row < h; row++)
            Buffer.BlockCopy(pixels, ((top + row) * n + left) * 4, centered, (origin + row * n) * 4, w * 4);
        var image = BitmapSource.Create(n, n, 96, 96, PixelFormats.Pbgra32, null, centered, n * 4);
        image.Freeze();
        return image;
    }

    private static void Check(int status) => Marshal.ThrowExceptionForHR(status, -1);
    private static void Release(nint value) { if (value != 0) Marshal.Release(value); }
}
