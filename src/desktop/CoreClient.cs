using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;

namespace YuanTable;

// Exactly one reader and one outstanding command per desktop connection.
// Events are notifications, not replies. Only committed snapshots drive the view.
internal sealed class CoreClient : IAsyncDisposable
{
    private readonly Process process;
    private readonly Task reader;
    private readonly SemaphoreSlim gate = new(1, 1);
    private volatile TaskCompletionSource<JsonElement>? current;
    private volatile string? failure;
    private volatile bool stopping;
    private string? commandId;
    public event Action<long>? Changed;
    public event Action? ChatChanged;
    public event Action<string?>? RoundChanged;
    public event Action<string>? Disconnected;
    internal string DataDirectory { get; }
    internal string CodexHomeNotice { get; }
#if YUAN_PORTABLE
    internal string NodeExecutable => process.MainModule?.FileName ?? throw new IOException("无法核实 Node 路径。");
#endif

    public CoreClient(string dir, Func<string?>? readUserHome = null)
    {
        DataDirectory = Path.GetFullPath(dir);
        var utf8 = new UTF8Encoding(false, true);
#if YUAN_PORTABLE
        var node = Path.Combine(AppContext.BaseDirectory, "runtime", "node", "node.exe");
        if (!File.Exists(node)) throw new FileNotFoundException("便携包内缺少 Node.js，请完整解压到新的可写目录。");
#else
        var node = Environment.GetEnvironmentVariable("PATH")?.Split(Path.PathSeparator)
            .Select(x => Path.Combine(x.Trim('"'), "node.exe"))
            .FirstOrDefault(x => Path.IsPathFullyQualified(x) && File.Exists(x))
            ?? throw new FileNotFoundException("请在 PATH 配置 Node.js 24。");
#endif
        var start = new ProcessStartInfo(node) {
            UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardInputEncoding = utf8, StandardOutputEncoding = utf8, StandardErrorEncoding = utf8,
            WorkingDirectory = AppContext.BaseDirectory
        };
#if YUAN_PORTABLE
        start.Environment.Remove("NODE_OPTIONS");
        start.Environment.Remove("NODE_PATH");
#endif
        // Explorer can predate both the user's PATH and CODEX_HOME. Give the
        // index, hooks and session transport the same home from process start.
        CodexHomeNotice = SupplyCodexHome(start.Environment, readUserHome ?? (() =>
            Environment.GetEnvironmentVariable("CODEX_HOME", EnvironmentVariableTarget.User)));
        start.ArgumentList.Add(Path.Combine(AppContext.BaseDirectory, "core", "main.mjs"));
        start.ArgumentList.Add(dir);
        process = Process.Start(start) ?? throw new IOException("无法启动本地核心");
        reader = ReadAsync();
    }

    internal static string SupplyCodexHome(IDictionary<string, string?> child, Func<string?> readUserHome)
    {
        const string key = "CODEX_HOME";
        if (child.TryGetValue(key, out var inherited) && !string.IsNullOrEmpty(inherited)) return "";
        string? home;
        try { home = readUserHome(); }
        catch (Exception ex) when (ex is UnauthorizedAccessException or System.Security.SecurityException or IOException)
        {
            return "无法读取 Windows 用户变量 CODEX_HOME，当前使用默认目录。";
        }
        if (string.IsNullOrEmpty(home)) return "";
        // Never turn a relative, device or network path into a discovery root.
        if (!Path.IsPathFullyQualified(home) || !char.IsAsciiLetter(home[0]) ||
            home[1] != ':' || home.AsSpan(2).IndexOfAny(":*?\"<>|") >= 0 || home.Any(char.IsControl))
            return "Windows 用户变量 CODEX_HOME 不是有效的本机绝对路径，当前使用默认目录。";
        child[key] = home;
        return "会话目录取自 Windows 用户变量 CODEX_HOME。";
    }

    private async Task ReadAsync()
    {
        var errors = process.StandardError.ReadToEndAsync();
        try
        {
            while (await process.StandardOutput.ReadLineAsync().ConfigureAwait(false) is string line)
            {
                using var doc = JsonDocument.Parse(line);
                var frame = doc.RootElement;
                if (frame.GetProperty("type").GetString() == "event")
                {
                    var item = frame.GetProperty("event");
                    if (item.TryGetProperty("channel",out var channel) && channel.GetString()=="chat")
                        ChatChanged?.Invoke();
                    else if (channel.ValueKind == JsonValueKind.String && channel.GetString()=="round")
                        RoundChanged?.Invoke(item.TryGetProperty("peer",out var table) && table.ValueKind==JsonValueKind.String
                            ?table.GetString():null);
                    else Changed?.Invoke(item.GetProperty("cursor").GetInt64());
                }
                else if (frame.GetProperty("id").GetString() == commandId)
                    current?.TrySetResult(frame.Clone());
            }
            var first = (await errors.ConfigureAwait(false)).Split('\n')
                .FirstOrDefault(x => x.Contains("Error:"))?.Trim();
            failure = first ?? "本地核心已退出，未自动重发请求。";
        }
        catch (Exception ex) { failure = ex.Message; }
        finally
        {
            var error = failure ?? "核心连接中断";
            current?.TrySetException(new IOException(error));
            if (!stopping) Disconnected?.Invoke(error);
        }
    }

    public async Task<JsonElement> SendAsync(object command)
    {
        await gate.WaitAsync();
        try
        {
            var body = JsonSerializer.SerializeToNode(command)!.AsObject();
            body["id"] = commandId = Guid.NewGuid().ToString("N");
            body["v"] = 1;
            var reply = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
            current = reply;
            if (stopping || failure != null) throw new IOException(failure ?? "正在退出");
            await process.StandardInput.WriteLineAsync(body.ToJsonString());
            // A Git batch can validate a whole series of commits on disk.
            var batch=body["op"]?.GetValue<string>() is "round.batchPreview" or "round.batchTrial" or "round.batchApply" or "round.batchCheck";
            var msg = await reply.Task.WaitAsync(TimeSpan.FromSeconds(batch?30:8));
            if (!msg.GetProperty("ok").GetBoolean()) throw new InvalidOperationException(msg.GetProperty("error").GetString());
            return msg.GetProperty("data");
        }
        finally { current = null; gate.Release(); }
    }

    public async ValueTask DisposeAsync()
    {
        stopping = true;
        process.StandardInput.Close();
        try { await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(3)); }
        catch (TimeoutException) { if (!process.HasExited) process.Kill(); }
        await reader;
        process.Dispose();
    }
}
