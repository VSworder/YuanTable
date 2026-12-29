using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Interop;

namespace YuanTable;

internal interface ITrayIcon : IDisposable
{
    event Action? ShowApp;
    event Action? Menu;
    event Action<bool>? BalloonClosed;
    event Action? Lost;
    bool Ensure(string tip);
    bool Notify(string title,string message);
    void Dismiss();
}

// Use the same native shell API on Windows 10 and 11. The window owns the
// HICON. Neither the icon nor the notification needs a shortcut or installer.
internal sealed class TrayIcon : ITrayIcon
{
    [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
    internal struct Data
    {
        public uint Size;
        public nint Window;
        public uint Id,Flags,Callback;
        public nint Icon;
        [MarshalAs(UnmanagedType.ByValTStr,SizeConst=128)] public string Tip;
        public uint State,StateMask;
        [MarshalAs(UnmanagedType.ByValTStr,SizeConst=256)] public string Body;
        public uint Version;
        [MarshalAs(UnmanagedType.ByValTStr,SizeConst=64)] public string Title;
        public uint Options;
        public Guid Guid;
        public nint BalloonIcon;
    }
    [DllImport("shell32.dll",ExactSpelling=true)]
    private static extern bool Shell_NotifyIconW(uint action,ref Data data);
    [DllImport("user32.dll",ExactSpelling=true,CharSet=CharSet.Unicode)]
    private static extern uint RegisterWindowMessageW(string name);
    [DllImport("user32.dll",ExactSpelling=true)]
    private static extern nint SendMessageW(nint window,uint msg,nint wp,nint lp);
    private const uint Add=0,Modify=1,Delete=2,SetVersion=4;
    private const uint Message=1,Icon=2,Tip=4,Info=16,Realtime=64,ShowTip=128;
    private const uint Callback=0x8000+417,GetIcon=0x7f;
    private readonly HwndSource source;
    private readonly uint restarted;
    private Data data;
    private bool added,disposed;
    public event Action? ShowApp;
    public event Action? Menu;
    public event Action<bool>? BalloonClosed;
    public event Action? Lost;

    internal TrayIcon(Window owner)
    {
        var window=new WindowInteropHelper(owner).Handle;
        source=HwndSource.FromHwnd(window)??throw new InvalidOperationException("主窗口尚未就绪。");
        restarted=RegisterWindowMessageW("TaskbarCreated");
        data=new() { Size=(uint)Marshal.SizeOf<Data>(),Window=window,Id=1,Callback=Callback,
            Title="",Body="",Tip="YuanTable",Version=4 };
        source.AddHook(Receive);
    }

    internal static string Fit(string text,int max)
    {
        var clean=text.ReplaceLineEndings(" ").Replace('\0',' ').Trim();
        if(clean.Length<=max) return clean;
        int end=max-1;
        if(char.IsHighSurrogate(clean[end-1])) end--;
        return clean[..end]+"…";
    }

    private static nint WindowIcon(nint window)
    {
        var icon=SendMessageW(window,GetIcon,0,0);
        return icon!=0?icon:SendMessageW(window,GetIcon,1,0);
    }
    internal static bool HasIcon(nint window)=>WindowIcon(window)!=0;
    public bool Ensure(string tip)
    {
        if(disposed || source.IsDisposed || restarted==0) return false;
        data.Tip=Fit(tip,127);
        data.Flags=Tip|ShowTip;
        if(added && Shell_NotifyIconW(Modify,ref data)) return true;
        added=false;
        data.Icon=WindowIcon(data.Window);
        if(data.Icon==0) return false;
        data.Flags|=Message|Icon;
        if(!Shell_NotifyIconW(Add,ref data)) return false;
        data.Flags=0;
        if(!Shell_NotifyIconW(SetVersion,ref data)) {
            Shell_NotifyIconW(Delete,ref data);
            return false;
        }
        return added=true;
    }
    public bool Notify(string title,string message)
    {
        if(!added || disposed) return false;
        var notice=data;
        notice.Flags=Info|Realtime;
        notice.Title=Fit(title,63);
        notice.Body=Fit(message,255);
        notice.Options=1|0x10|0x80; // NIIF_INFO, NOSOUND, RESPECT_QUIET_TIME
        notice.Version=0;
        return Shell_NotifyIconW(Modify,ref notice);
    }
    public void Dismiss()
    {
        if(!added || disposed) return;
        var clear=data;
        clear.Flags=Info;
        Shell_NotifyIconW(Modify,ref clear);
    }
    private nint Receive(nint window,int msg,nint wp,nint lp,ref bool handled)
    {
        if(disposed) return 0;
        if(restarted!=0 && msg==restarted) {
            added=false;
            source.Dispatcher.InvokeAsync(()=>{
                if(disposed) return;
                BalloonClosed?.Invoke(false);
                if(!Ensure(data.Tip)) Lost?.Invoke();
            });
        }
        if(msg!=Callback || !added || (((long)lp>>16)&0xffff)!=data.Id) return 0;
        handled=true;
        // Always unwind the native callback before opening a WPF window.
        int code=(int)((long)lp&0xffff);
        if(code is 0x400 or 0x401 or 0x7b or 0x403 or 0x404 or 0x405)
            source.Dispatcher.InvokeAsync(()=>{
                if(disposed) return;
                switch(code) {
                    case 0x400: case 0x401: ShowApp?.Invoke(); break;
                    case 0x7b: Menu?.Invoke(); break;
                    case 0x403: case 0x404: case 0x405: BalloonClosed?.Invoke(code==0x405); break;
                }
            });
        return 0;
    }
    public void Dispose()
    {
        if(disposed) return;
        disposed=true;
        if(added) Shell_NotifyIconW(Delete,ref data);
        if(!source.IsDisposed) source.RemoveHook(Receive);
        added=false;
    }
}
