using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace YuanTable;

public partial class MainWindow : Window
{
    private CoreClient? client;
    private JsonElement? snapshot;
    private bool online, busy, refreshing, closing, openingInbox;
    private long notified, displayed;
    private string directory = "";

    public MainWindow()
    {
        InitializeComponent();
        Chat.CaptionChanged += UpdateCaption;
        Round.CaptionChanged += UpdateCaption;
        Round.TablesChanged += rows=>{
            Chat.UpdateTables(RecentTable.Messages(rows));
            UpdateInboxBadge(rows);
        };
        UpdateCaption();
        Chat.OpenRounds.Click += (_,_)=>OpenRound(null);
        Chat.StartRound.Click += (_,_)=>OpenRound(null);
        Chat.TableSelected += OpenRound;
        Chat.GlobalDesk.Click += OpenInbox;
        Round.ShelfInbox.Click += OpenInbox;
        Round.Rail.GlobalDesk.Click += OpenInbox;
        Chat.AddressBook.Click += OpenAddressBook;
        Round.ShelfContacts.Click += OpenAddressBook;
        Chat.Access.Click += OpenAccess;
        Round.Access.Click += OpenAccess;
        Round.Rail.Access.Click += OpenAccess;
        Round.Rail.Messages.Foreground=(Brush)FindResource("Mint");
        Round.Rail.Messages.Click += ReturnToMessages;
        Round.Back.Click += ReturnToMessages;
        Chat.Workbench.Click += (_,_) => ShowPage(Bench);
        Chat.Retry.Click += SyncClicked;
        LeftDesk.Init("A", RunAsync);
        RightDesk.Init("B", RunAsync);
        Filter.ItemsSource = new[] { "全部会场", "只看甲桌", "只看乙桌" };
        Filter.SelectedIndex = 0;
    }

    private async void ReturnToMessages(object sender,RoutedEventArgs e)
    {
        if(closing || Chat.Busy || !Round.Back.IsEnabled) return;
        // The existing Back handler already saves drafts and stops this table's timer.
        if(sender==Round.Rail.Messages) Round.LeaveTableView();
        ShowPage(Chat);
        await Chat.ReturnToMessagesAsync();
    }

    private void UpdateInboxBadge(RecentTable[]? overview)
    {
        // Same per-desk de-duplication as the inbox and tray. No new polling, no
        // notices triggered here, and no disclosure of hidden meeting titles.
        int count=overview==null?0:DeskInbox.Targets(overview).Count(t=>t.Issue.Alert!=null);
        Chat.Rail.ShowAlerts(count);
        Round.Rail.ShowAlerts(count);
        var button=Round.ShelfInbox;
        button.Content=overview==null?"待办未同步":count>0?"待办 "+(count>99?"99+":count.ToString()):"工作台";
        button.ToolTip=overview==null?"重新连接后再核对工作台":Round.Rail.GlobalDesk.ToolTip;
        button.Foreground=count>0?Brushes.SandyBrown:(Brush)FindResource("Muted");
        button.Background=count>0?(Brush)FindResource("Panel"):Brushes.Transparent;
        button.BorderBrush=count>0?Brushes.SandyBrown:(Brush)FindResource("Stroke");
    }

    private async void OpenAddressBook(object sender,RoutedEventArgs e)
    {
        if(!online || closing || busy || Chat.Busy || Round.Busy) return;
        if(Round.Visibility==Visibility.Visible) {
            if(!Round.Back.IsEnabled) return;
            Round.LeaveTableView();
            ShowPage(Chat);
        }
        await Chat.OpenAddressBookAsync(Round);
    }

    private void ShowPage(FrameworkElement page)
    {
        Chat.Visibility = page == Chat ? Visibility.Visible : Visibility.Collapsed;
        Round.Visibility = page == Round ? Visibility.Visible : Visibility.Collapsed;
        Bench.Visibility = page == Bench ? Visibility.Visible : Visibility.Collapsed;
        UpdateCaption();
    }

    private void UpdateCaption()
    {
        var page = Round.Visibility == Visibility.Visible ? Round.Caption :
            Bench.Visibility == Visibility.Visible ? "本地模拟" : Chat.Caption;
        var title = page + " · YuanTable";
        if (Title != title) Title = title;
    }

    private void MinimizeClicked(object sender, RoutedEventArgs e) => SystemCommands.MinimizeWindow(this);
    private void CloseClicked(object sender, RoutedEventArgs e) => SystemCommands.CloseWindow(this);
    private void MaximizeClicked(object sender, RoutedEventArgs e)
    {
        if (WindowState == WindowState.Maximized) SystemCommands.RestoreWindow(this);
        else SystemCommands.MaximizeWindow(this);
    }

    protected override void OnStateChanged(EventArgs e)
    {
        base.OnStateChanged(e);
        bool maximized = WindowState == WindowState.Maximized;
        MaximizeButton.ToolTip = maximized ? "还原" : "最大化";
        MaximizeGlyph.Visibility = maximized ? Visibility.Collapsed : Visibility.Visible;
        RestoreGlyph.Visibility = maximized ? Visibility.Visible : Visibility.Collapsed;
        Surface.Margin = maximized ? MaximizedFrame() : default;
    }

    [DllImport("user32.dll", ExactSpelling=true)]
    private static extern int GetSystemMetrics(int index);

    // A maximized window's invisible resize frame extends beyond the work area.
    // WindowChrome includes it in our client area, so keep content inside the frame.
    private Thickness MaximizedFrame()
    {
        const int SM_CXSIZEFRAME = 32, SM_CYSIZEFRAME = 33, SM_CXPADDEDBORDER = 92;
        var dpi = VisualTreeHelper.GetDpi(this);
        int padding = GetSystemMetrics(SM_CXPADDEDBORDER);
        double x = (GetSystemMetrics(SM_CXSIZEFRAME) + padding) / dpi.DpiScaleX;
        double y = (GetSystemMetrics(SM_CYSIZEFRAME) + padding) / dpi.DpiScaleY;
        return new Thickness(x, y, x, y);
    }

    private async void OpenAccess(object sender,RoutedEventArgs e)
    {
        if(!online || closing || busy || client==null || Chat.Busy || Round.Busy) return;
        if(Round.AnyActive) {
            MessageBox.Show(this,"有圆桌正在运行或排队，结束后可调整本机接入。","本机接入");
            return;
        }
        var connection=client;
        var window=new AccessWindow(connection.SendAsync,connection.CodexHomeNotice) { Owner=this };
        window.ShowDialog();
        if(window.Changed && !closing && online && client==connection && Round.Visibility==Visibility.Visible)
            Round.Refresh.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
    }

    private async void OpenRound(string? peer)
    {
        if (!online || busy || Chat.Busy || Round.Busy) return;
        ShowPage(Round);
        await Round.LoadAsync(peer);
    }

    private async void OpenInbox(object sender,RoutedEventArgs e)
    {
        if(openingInbox || closing || !online || busy || client==null || Chat.Busy || Round.Busy || HasDialog()) return;
        if(!Round.CanNavigateFromNotice) { Round.NoticeBlocked(); return; }
        var source=client;
        var page=Round.Visibility;
        openingInbox=true;
        try {
            var result=await source.SendAsync(new {op="round.recent",forInbox=true});
            if(client!=source || closing || Round.Visibility!=page || HasDialog() || !Round.CanNavigateFromNotice) return;
            var tables=RecentTable.Read(result,source.DataDirectory);
            UpdateInboxBadge(tables);
            var inbox=new DeskInbox(tables) {Owner=this};
            Round.TablesChanged+=inbox.UpdateTables;
            try {
                if(inbox.ShowDialog()!=true) return;
            } finally { Round.TablesChanged-=inbox.UpdateTables; }
            if(inbox.Selection is not { } target || client!=source || closing || !Round.CanNavigateFromNotice) return;
            ShowPage(Round);
            await Round.LocateAsync(target.Peer,target.Issue);
        } catch(Exception error) {
            if(!closing) MessageBox.Show(this,error.Message,"无法打开工作台",MessageBoxButton.OK,MessageBoxImage.Warning);
        } finally { openingInbox=false; }
    }

    private void BackClicked(object sender, RoutedEventArgs e)
    {
        ShowPage(Chat);
    }

    internal async Task StartAsync(string dir)
    {
        directory = dir;
        busy = true;
        UpdateButtons();
        try
        {
            var previous = client;
            client = null;
            if (previous != null) await previous.DisposeAsync();
            var connection = client = new CoreClient(dir);
            connection.Disconnected += error => Dispatcher.InvokeAsync(() => {
                if (!closing && client == connection) Offline(error);
            });
            displayed = notified = 0;
            connection.Changed += cursor => Dispatcher.InvokeAsync(() => {
                if (closing || client != connection) return;
                notified = Math.Max(notified, cursor);
                if (online && !busy && !refreshing && notified > displayed) _ = ReceiveAsync(connection);
            });
            var hello = await connection.SendAsync(new { op="hello" });
            if (hello.GetProperty("version").GetInt32()!=1 || hello.GetProperty("mode").GetString()!="simulation" ||
                !hello.TryGetProperty("chat",out var capabilities) ||
                capabilities.GetProperty("nativeSend").GetString()!="preview-required")
                throw new InvalidOperationException("本地接口版本或运行模式不匹配");
            online = true;
            Connection.Text = "核心在线";
            Indicator.Fill = (Brush)FindResource("Mint");
            Sync.Content = "同步状态";
            await RefreshAsync();
            await Chat.ConnectAsync(connection, dir);
            Round.Connect(connection);
            if(tray!=null) {
                ResetTray();
                await Round.RefreshShelfAsync();
            }
        }
        catch (Exception ex) { Offline(ex.Message); }
        finally { Unlock(); }
    }

    private void Offline(string message)
    {
        online = false;
        UpdateInboxBadge(null);
        ResetTray();
        if(tray!=null && !IsVisible && (!tray.Ensure(TrayTip) ||
            traySettings.Notifications && !tray.Notify("YuanTable","本地核心已断开，打开圆桌核对待办。")))
            ShowWithoutActivation();
        Chat.Disconnect(message);
        Round.Disconnect(message);
        Indicator.Fill = Brushes.LightSalmon;
        Connection.Text = "已断开";
        Sync.Content = "重连核心";
        ShowError(message);
        UpdateButtons();
    }

    private void ShowError(string message)
    {
        Note.Foreground = Brushes.LightSalmon;
        Note.Text = message;
        Note.ToolTip = message;
    }

    private void UpdateButtons()
    {
        Sync.IsEnabled = !busy && !closing;
        LeftDesk.IsEnabled = RightDesk.IsEnabled = online && !busy && !closing;
        Demo.IsEnabled = LeftDesk.IsEnabled && LeftDesk.Idle && RightDesk.Idle;
    }

    private void Unlock()
    {
        busy = false;
        UpdateButtons();
        if (online && !closing && !refreshing && notified > displayed) _ = ReceiveAsync(client!);
    }

    // A push may arrive during text input or a decision on the other desk.
    // Coalesce by cursor and leave both controls interactive during reads.
    private async Task ReceiveAsync(CoreClient source)
    {
        refreshing = true;
        try
        {
            while (!busy && !closing && online && notified > displayed && source == client)
                await RefreshAsync();
        }
        catch (Exception ex) { if (!closing && source == client) Offline(ex.Message); }
        finally { refreshing = false; }
    }

    private async Task RunAsync(object? command)
    {
        if (!online || busy || closing) return;
        busy = true;
        UpdateButtons();
        try
        {
            if (command != null) await client!.SendAsync(command);
            await RefreshAsync();
        }
        catch (InvalidOperationException ex) { ShowError(ex.Message); }
        catch (Exception ex) { Offline(ex.Message); }
        finally { Unlock(); }
    }

    private async Task RefreshAsync()
    {
        var source = client!;
        var data = await source.SendAsync(new { op="snapshot" });
        if (closing || source!=client || data.GetProperty("cursor").GetInt64()<displayed) return;
        displayed = data.GetProperty("cursor").GetInt64();
        snapshot = data;
        LeftDesk.Render(data);
        RightDesk.Render(data);
        RenderTimeline(data);
        UpdateButtons();
        Note.Foreground = (Brush)FindResource("Muted");
        Note.Text = "已同步至事件 " + displayed + "   ·   数据保存在本机";
        Note.ToolTip = directory;
        Counters.Text = $"执行器调用  {data.GetProperty("calls")}      源事件投递  {data.GetProperty("delivered")}";
    }

    private void RenderTimeline(JsonElement data)
    {
        var rows = data.GetProperty("events").EnumerateArray().Reverse()
            .Where(e=>Filter.SelectedIndex==0 || e.GetProperty("meetingId").GetString()==(Filter.SelectedIndex==1?"A":"B"))
            .Select(e=>{
                bool a=e.GetProperty("meetingId").GetString()=="A";
                return new {
                    Clock = e.GetProperty("at").GetDateTimeOffset().ToLocalTime().ToString("HH:mm:ss.fff"),
                    DeskName = a ? "甲桌" : "乙桌", Accent = a ? (Brush)FindResource("Mint") : Desk.Blue,
                    Label = Labels.Name(e.GetProperty("type").GetString()!),
                    Detail = e.GetProperty("detail").GetString(),
                    Key = e.GetProperty("runId").GetString()![..6] + " / " + e.GetProperty("seq")
                };
            }).ToList();
        Timeline.ItemsSource = rows;
        Empty.Visibility = rows.Count==0 ? Visibility.Visible : Visibility.Collapsed;
        HistoryCount.Text = $"最近 {rows.Count} 条";
    }

    private void FilterChanged(object sender, SelectionChangedEventArgs e)
    {
        if (snapshot is {} data) RenderTimeline(data);
    }

    private async void SyncClicked(object sender, RoutedEventArgs e)
    {
        if (!online) await StartAsync(directory);
        else await RunAsync(null);
    }

    private async void DemoClicked(object sender, RoutedEventArgs e)
    {
        if (string.IsNullOrWhiteSpace(LeftDesk.Prompt.Text) || string.IsNullOrWhiteSpace(RightDesk.Prompt.Text))
        {
            ShowError("并发示例使用两张桌的输入，请先填写两项任务。");
            return;
        }
        LeftDesk.ResetDemo();
        RightDesk.ResetDemo();
        await RunAsync(LeftDesk.Request());
        await RunAsync(RightDesk.Request());
    }

    internal async Task StopAsync()
    {
        closing = true;
        DetachTray();
        Round.SaveLocalState();
        Chat.Disconnect("正在退出");
        Round.Disconnect("正在退出");
        UpdateButtons();
        if (client!=null) await client.DisposeAsync();
    }

    private async Task<DeskInbox.Target[]> ExitRowsAsync()
    {
        var rows=lastOverview;
        var source=client;
        var extra=new List<DeskInbox.Target>();
        void Add(string title,string label)=>extra.Add(new("",title,new("running",label)));
        if(online && source!=null) {
            try {
                var state=await source.SendAsync(new {op="round.recent",forInbox=true});
                if(source!=client) throw new InvalidOperationException("核心已切换。");
                rows=RecentTable.Read(state,source.DataDirectory);
            } catch(Exception) { Add("状态未知","待办刷新失败，请重开后核对"); }
        } else Add("核心已断开","无法核实全部待办");
        if(!LeftDesk.Idle || !RightDesk.Idle || Chat.HasActive) Add("本地模拟","仍在运行");
        if(Round.DraftWriteFailed) Add("本机草稿","保存失败，退出可能丢失未发内容");
        return [..TrayInbox.ExitRows(rows),..extra];
    }

    private async void WindowClosing(object? sender, CancelEventArgs e)
    {
        if (closing) return;
        e.Cancel = true;
        if(reviewingExit) return;
        bool quit=exitRequested;
        exitRequested=false;
        if(!quit && tray!=null && traySettings.CloseToTray && lastTip!=null) { HideToTray();return; }
        if (busy || Chat.Busy || Round.Busy) { MessageBox.Show(this,"正在同步，请稍后退出。"); return; }
        reviewingExit=true;
        try {
            await System.Windows.Threading.Dispatcher.Yield();
            Round.SaveLocalState();
            var pending=await ExitRowsAsync();
            if(pending.Length>0) {
                var review=new DeskInbox(pending){Owner=this};
                if(review.ShowDialog()!=true) return;
                var latest=await ExitRowsAsync();
                if(latest.Except(pending).Any()) {
                    MessageBox.Show(this,"有新的在途任务或待办，退出前请重新核对。","圆桌状态有变");
                    return;
                }
            }
            if(closing || busy || Chat.Busy || Round.Busy || HasDialog()) return;
            await StopAsync();
            Application.Current.Shutdown();
        } catch(Exception ex) {
            MessageBox.Show(this,ex.Message,"退出圆桌时发生错误");
            if(closing) Application.Current.Shutdown(1);
        } finally {
            reviewingExit=false;
            if(!closing) TryNotify();
        }
    }
}
