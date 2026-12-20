using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace YuanTable;

public partial class Desk : UserControl
{
    internal static readonly Brush Blue = new SolidColorBrush(Color.FromRgb(137,185,255));
    private static readonly string[] Modes = ["normal","approval","failure","gap","disconnect","lost_receipt"];
    private string meeting = "";
    private JsonElement? current;
    private bool opened;
    private Func<object, Task> dispatch = null!;
    internal bool Idle => current == null;
    internal string State => current?.GetProperty("state").GetString() ?? "idle";

    public Desk() => InitializeComponent();

    internal void Init(string id, Func<object,Task> send)
    {
        meeting = id;
        dispatch = send;
        bool a = id == "A";
        Tab.Fill = Emblem.Fill = a ? (Brush)FindResource("Mint") : Blue;
        Title.Text = a ? "甲桌" : "乙桌";
        Letter.Text = id;
        Session.ItemsSource = new[] { "会话 01", "会话 02" };
        Scenario.ItemsSource = new[] { "正常执行", "需要审批", "模拟失败", "乱序与重复", "断线补读", "丢失回执" };
        Prompt.Text = meeting == "A" ? "整理本轮讨论要点" : "核对方案中的未决问题";
        ResetDemo();
        Badge.Text = "连接中";
    }

    internal void ResetDemo()
    {
        Session.SelectedIndex = meeting == "A" ? 0 : 1;
        Scenario.SelectedIndex = 0;
    }

    internal object Request(int durationMs = 4800) => new {
        op = "submit", requestId = Guid.NewGuid().ToString("N"), meetingId = meeting,
        sessionId = Session.SelectedIndex == 0 ? "01" : "02",
        text = Prompt.Text, scenario = Modes[Scenario.SelectedIndex], durationMs
    };

    private void Submit(object sender, RoutedEventArgs e) => _ = dispatch(Request());
    private void Decline(object sender, RoutedEventArgs e) => Decide("reject");
    private void Decide(string choice)
    {
        if (current is not { } r || State != "waiting_approval") return;
        _ = dispatch(new { op="decide", meetingId=meeting, runId=r.GetProperty("runId").GetString(),
            approvalId=r.GetProperty("approval").GetProperty("id").GetString(), via="desktop", choice });
    }
    private void Handle(object sender, RoutedEventArgs e)
    {
        if (current is not { } r) return;
        if (State == "waiting_approval") Decide("approve");
        else _ = dispatch(new { op=State=="uncertain"?"verify":"cancel", runId=r.GetProperty("runId").GetString() });
    }

    internal void Render(JsonElement snapshot)
    {
        var runs = snapshot.GetProperty("runs").EnumerateArray()
            .Where(r => r.GetProperty("meetingId").GetString()==meeting).ToList();
        var focus = runs.FirstOrDefault();
        var state = focus.ValueKind == JsonValueKind.Undefined ? "idle" : focus.GetProperty("state").GetString();
        bool finished = state is "idle" or "completed" or "failed" or "cancelled";
        if (state != "idle" && (!opened || (!finished && current?.GetProperty("runId").GetString()!=focus.GetProperty("runId").GetString())))
        {
            Prompt.Text = focus.GetProperty("text").GetString();
            Session.SelectedIndex = focus.GetProperty("sessionId").GetString()=="01" ? 0 : 1;
            Scenario.SelectedIndex = Array.IndexOf(Modes,focus.GetProperty("scenario").GetString());
        }
        opened = true;
        current = finished ? null : focus;
        Prompt.IsReadOnly = !finished;
        Send.IsEnabled = Session.IsEnabled = Scenario.IsEnabled = finished;
        Badge.Text = Labels.Name(state!);
        Badge.Foreground = state switch {
            "failed" => Brushes.LightSalmon,
            "uncertain" or "waiting_approval" or "queued" or "cancel_requested" => Brushes.Khaki,
            "running" or "completed" => (Brush)FindResource("Mint"),
            _ => (Brush)FindResource("Muted")
        };
        Action.Content = state switch { "waiting_approval"=>"批准", "uncertain"=>"核对回执", _=>"取消" };
        Action.Visibility = finished || state=="cancel_requested" ? Visibility.Collapsed : Visibility.Visible;
        Reject.Visibility = state=="waiting_approval" ? Visibility.Visible : Visibility.Collapsed;
        string? runId = state == "idle" ? null : focus.GetProperty("runId").GetString();
        string? latest = snapshot.GetProperty("events").EnumerateArray().Reverse()
            .Where(e=>e.GetProperty("runId").GetString()==runId)
            .Select(e=>e.GetProperty("detail").GetString()).FirstOrDefault();
        Detail.Text = state switch {
            "idle" => "等待发起第一项任务",
            "uncertain" => "会话仍受保护，核对后再继续",
            "queued" => focus.GetProperty("reason").GetString(),
            "waiting_approval" => "是否允许执行上面的模拟任务？",
            _ => latest ?? focus.GetProperty("result").GetString() ?? Badge.Text
        };
        Detail.ToolTip = Detail.Text;
    }
}

internal static class Labels
{
    public static string Name(string value) => value switch {
        "idle" => "就绪", "running" => "执行中", "queued" => "排队中",
        "cancel_requested" => "正在取消", "cancelled" => "已取消",
        "completed" => "已完成", "failed" => "失败", "waiting_approval" => "等待审批",
        "uncertain" => "待核实", "decision" => "审批决定", "verified_stopped" => "已核对",
        "activity" => "工具活动", "text.delta" => "正文增量", "blocked" => "等待会话",
        "gap" => "补读事件", "expired" => "审批过期", _ => value
    };
}
