using System.IO;
using System.Windows;

namespace YuanTable;

public partial class App : Application
{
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
        var window = new MainWindow();
        window.Show();
        await window.StartAsync(Path.Combine(AppContext.BaseDirectory, "simulation-data"));
    }
}
