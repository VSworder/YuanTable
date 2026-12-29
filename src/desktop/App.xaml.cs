using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Windows;

namespace YuanTable;

public partial class App : Application
{
    private InstanceSignal? instance;
    protected override async void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
#if YUAN_PORTABLE
        if (e.Args is ["--check-runtime"])
        {
            try
            {
                var dir = Directory.CreateTempSubdirectory("yuantable-check-");
                string node;
                try
                {
                    await using var probe = new CoreClient(dir.FullName);
                    await probe.SendAsync(new { op = "hello" });
                    node = probe.NodeExecutable;
                }
                finally { dir.Delete(true); }
                Console.WriteLine(System.Text.Json.JsonSerializer.Serialize(new {
                    ok = true, node, coreclr = typeof(object).Assembly.Location,
                    desktop = typeof(Application).Assembly.Location
                }));
                Shutdown(0);
            }
            catch (Exception ex) { Console.Error.WriteLine(ex.Message); Shutdown(1); }
            return;
        }
#endif
#if !YUAN_TRIAL
        if (e.Args is ["--probe-tray"])
        {
            try { await YuanTable.MainWindow.ProbeTrayAsync();Shutdown(0); }
            catch(Exception ex) { Console.Error.WriteLine(ex);Shutdown(1); }
            return;
        }
        if (e.Args.Contains("--smoke"))
        {
            var dir = Directory.CreateTempSubdirectory("yuantable-smoke-");
            int result = 0;
            try
            {
                await DesktopSmoke.RunAsync(dir.FullName, e.Args.Contains("--preview"));
                Console.WriteLine("WPF / Node / SQLite smoke OK");
            }
            catch (Exception ex) { Console.Error.WriteLine(ex); result = 1; }
            finally { dir.Delete(true); }
            Shutdown(result);
            return;
        }
#endif
        var root=Path.Combine(AppContext.BaseDirectory, "simulation-data");
        try {
            instance=InstanceSignal.Open(root);
            if(instance==null) { Shutdown(); return; }
        } catch(Exception ex) {
            MessageBox.Show("无法核对同一份数据是否已在使用，请先查看托盘。\n"+ex.Message,"YuanTable");
            Shutdown(1);
            return;
        }
        var window = new MainWindow();
        window.Show();
        instance.Listen(()=>Dispatcher.InvokeAsync(window.RestoreWindow));
        window.AttachTray(root);
        await window.StartAsync(root);
    }
    protected override void OnSessionEnding(SessionEndingCancelEventArgs e)
    {
        base.OnSessionEnding(e);
        if(!e.Cancel && MainWindow is MainWindow window) window.EndSession();
    }
    protected override void OnExit(ExitEventArgs e)
    {
        instance?.Dispose();
        base.OnExit(e);
    }
}

// A second click can only ask the running instance to show itself. There is
// no command channel, argument forwarding, polling, or surviving lock file.
internal sealed class InstanceSignal : IDisposable
{
    private readonly EventWaitHandle signal;
    private RegisteredWaitHandle? listener;
    private InstanceSignal(EventWaitHandle handle)=>signal=handle;
    internal static InstanceSignal? Open(string root)
    {
        var path=Path.TrimEndingDirectorySeparator(Path.GetFullPath(root)).ToUpperInvariant();
        var tag=Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(path)));
        var handle=new EventWaitHandle(false,EventResetMode.AutoReset,@"Local\YuanTable-Show-"+tag,out bool created);
        if(created) return new(handle);
        using(handle) handle.Set();
        return null;
    }
    internal void Listen(Action show)
    {
        listener=ThreadPool.RegisterWaitForSingleObject(signal,(_,_)=>show(),null,Timeout.Infinite,false);
    }
    public void Dispose()
    {
        listener?.Unregister(null);
        signal.Dispose();
    }
}
