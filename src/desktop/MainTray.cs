using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Threading;

namespace YuanTable;

internal record TraySettings(bool CloseToTray=true,bool Notifications=true);

public partial class MainWindow
{
    private readonly TrayInbox notices=new();
    private readonly DispatcherTimer balloonTimer=new();
    private readonly DispatcherTimer deadlineTimer=new(){Interval=TimeSpan.FromSeconds(30)};
    private ITrayIcon? tray;
    private string? traySettingsPath;
    private TraySettings traySettings=new();
    private bool exitRequested,reviewingExit,openingActivity,balloonPending;
    private ContextMenu? trayMenu;
    private string? lastTip;
    private RecentTable[] lastOverview=[];
    private string TrayTip=>!online?"YuanTable · 核心未连接":notices.Count>0?
        $"YuanTable · {notices.Count} 项需要处理":"YuanTable · 打开圆桌";

    internal void AttachTray(string root,ITrayIcon? icon=null)
    {
        var path=Path.Combine(root,"round-view","tray.json");
        try {
            if(File.Exists(path)) traySettings=JsonSerializer.Deserialize<TraySettings>(File.ReadAllBytes(path))
                ??throw new InvalidDataException("托盘设置为空。");
            traySettingsPath=path;
        } catch(Exception ex) when(ex is JsonException or InvalidDataException or UnauthorizedAccessException or IOException) {
            traySettings=new(false,false);
            MessageBox.Show(this,"托盘设置读取失败，保留原文件。本次关窗将退出，不发系统提醒。\n"+ex.Message,"YuanTable");
        }
        PreviewKeyDown+=(_,e)=>{
            if(e.Key==Key.Q && Keyboard.Modifiers==ModifierKeys.Control) {
                e.Handled=true;
                if(!e.IsRepeat) RequestExit();
            }
        };
        CloseButton.PreviewMouseRightButtonUp+=(_,e)=>{e.Handled=true;OpenTrayMenu();};
        try {
            tray=icon??new TrayIcon(this);
            tray.ShowApp+=RestoreWindow;
            tray.Menu+=OpenTrayMenu;
            tray.BalloonClosed+=FinishNotice;
            tray.Lost+=TrayUnavailable;
            if(!tray.Ensure(TrayTip)) TrayUnavailable();
            else { lastTip=TrayTip;UpdateCloseHint(); }
        } catch(Exception ex) {
            tray?.Dispose();
            tray=null;
            UpdateCloseHint();
            MessageBox.Show(this,"无法使用系统托盘，关窗将退出。\n"+ex.Message,"YuanTable");
        }
        Round.TablesChanged+=UpdateTray;
        balloonTimer.Tick+=BalloonTick;
        deadlineTimer.Tick+=async(_,_)=>{
            // An idle budget can expire without producing a wire event.
            if(!closing && online && !Round.Busy && !reviewingExit) await Round.RefreshShelfAsync();
        };
    }

    private void UpdateCloseHint()
    {
        CloseButton.ToolTip=tray!=null && lastTip!=null && traySettings.CloseToTray?
            "关闭到托盘 · 右键查看选项 · Ctrl+Q 完全退出":"退出圆桌 · 右键查看选项";
    }
    private void TrayUnavailable()
    {
        lastTip=null;
        UpdateCloseHint();
        if(closing) return;
        if(!IsVisible) RestoreWindow();
        if(!reviewingExit)
            MessageBox.Show(this,"Windows 托盘暂时不可用。圆桌将保留窗口，仍可在工作台查看待办。","YuanTable");
    }
    internal void RestoreWindow()
    {
        if(closing) return;
        if(!IsVisible) Show();
        if(WindowState==WindowState.Minimized) SystemCommands.RestoreWindow(this);
        (OwnedWindows.Cast<Window>().LastOrDefault(w=>w.IsVisible)??this).Activate();
    }
    private void ShowWithoutActivation()
    {
        if(closing || IsVisible) return;
        bool original=ShowActivated;
        try { ShowActivated=false;Show(); }
        finally { ShowActivated=original; }
    }
    private void ChangeTray(TraySettings next)
    {
        if(traySettingsPath==null) return;
        try {
            DeskPreferences.WriteJson(traySettingsPath,next);
            traySettings=next;
            UpdateCloseHint();
            UpdateTray(lastOverview);
        } catch(Exception ex) {
            RestoreWindow();
            MessageBox.Show(this,"托盘设置未保存。\n"+ex.Message,"YuanTable");
        }
    }
    private void OpenTrayMenu()
    {
        if(closing || reviewingExit || trayMenu?.IsOpen==true) return;
        var popup=trayMenu=new ContextMenu {Placement=PlacementMode.MousePoint,PlacementTarget=CloseButton};
        void Add(string title,Action action,bool enabled=true,bool? check=null) {
            var item=new MenuItem {Header=title,IsEnabled=enabled,IsCheckable=check.HasValue,IsChecked=check==true};
            item.Click+=(_,_)=>{popup.IsOpen=false;action();};
            popup.Items.Add(item);
        }
        Add("打开圆桌",RestoreWindow);
        Add("工作台"+(notices.Count==0?"":"  ·  "+notices.Count),()=>{
            RestoreWindow();
            if(!HasDialog()) OpenInbox(this,new RoutedEventArgs());
        },online);
        popup.Items.Add(new Separator());
        Add("关闭窗口时转入托盘",()=>ChangeTray(traySettings with {CloseToTray=!traySettings.CloseToTray}),
            traySettingsPath!=null && tray!=null,traySettings.CloseToTray);
        Add("重要事项系统提醒",()=>ChangeTray(traySettings with {Notifications=!traySettings.Notifications}),
            traySettingsPath!=null && tray!=null,traySettings.Notifications);
        popup.Items.Add(new Separator());
        Add("完全退出     Ctrl+Q",RequestExit);
        popup.Closed+=(_,_)=>{if(trayMenu==popup) trayMenu=null;};
        popup.IsOpen=true;
    }
    private bool HasDialog()=>!IsEnabled || OwnedWindows.Cast<Window>().Any(w=>w.IsVisible);
    private void RequestExit()
    {
        if(closing || reviewingExit) return;
        RestoreWindow();
        if(HasDialog()) return;
        exitRequested=true;
        Close();
    }

    internal bool HideToTray()
    {
        if(tray==null || !traySettings.CloseToTray || closing || reviewingExit || HasDialog()) return false;
        if(!tray.Ensure(TrayTip)) { TrayUnavailable();return false; }
        lastTip=TrayTip;
        Round.SaveLocalState();
        Hide();
        return true;
    }

    private void UpdateTray(RecentTable[] rows)
    {
        if(closing || tray==null) return;
        lastOverview=rows;
        notices.Update(rows,traySettings.Notifications);
        if(lastTip!=TrayTip) {
            if(!tray.Ensure(TrayTip)) {
                if(lastTip!=null || !IsVisible) TrayUnavailable();
                return;
            }
            lastTip=TrayTip;
            UpdateCloseHint();
        }
        if(rows.Any(t=>t.Timed)) deadlineTimer.Start();
        else deadlineTimer.Stop();
        if(notices.Current is {} showing && !notices.IsLive(showing) && !balloonPending) {
            // Discard an obsolete notice before considering the next one.
            balloonPending=true;
            tray.Dismiss();
            DelayNext();
        }
        TryNotify();
    }
    private void TryNotify()
    {
        if(tray==null || closing || reviewingExit || balloonTimer.IsEnabled || !online) return;
        if(notices.Begin() is not {} item) return;
        var number=item.Issue.Number is int n?"  #"+n:"";
        balloonPending=false;
        if(!tray.Notify("圆桌 · "+item.Title,item.Issue.Alert+number+"。点击查看本桌事项。")) {
            notices.End();
            lastTip=null;
            CloseButton.ToolTip="系统提醒未送达，待办仍在工作台 · 右键查看选项";
            if(tray.Ensure(TrayTip)) lastTip=TrayTip;
            else if(!IsVisible) TrayUnavailable();
            DelayNext();
            return;
        }
        // Windows can suppress notifications without reporting a click.
        balloonTimer.Interval=TimeSpan.FromSeconds(35);
        balloonTimer.Start();
    }
    private void BalloonTick(object? sender,EventArgs e)
    {
        balloonTimer.Stop();
        if(notices.Current!=null && !balloonPending) {
            balloonPending=true;
            tray?.Dismiss();
            DelayNext();
            return;
        }
        notices.End();
        balloonPending=false;
        TryNotify();
    }
    private void DelayNext()
    {
        balloonTimer.Stop();
        balloonTimer.Interval=TimeSpan.FromMilliseconds(450);
        balloonTimer.Start();
    }
    private async void FinishNotice(bool clicked)
    {
        if(closing || notices.Current==null) return;
        var target=notices.End()!;
        DelayNext();
        if(!clicked || reviewingExit) return;
        RestoreWindow();
        if(HasDialog() || openingActivity || !online || busy || Chat.Busy || client==null) return;
        if(!notices.IsLive(target) || !Round.CanNavigateFromNotice) {
            if(!Round.CanNavigateFromNotice) Round.NoticeBlocked();
            else OpenInbox(this,new RoutedEventArgs());
            return;
        }
        var source=client;
        openingActivity=true;
        try {
            var result=await source.SendAsync(new {op="round.recent",forInbox=true});
            if(source!=client || closing || HasDialog() || !Round.CanNavigateFromNotice) return;
            var rows=RecentTable.Read(result,source.DataDirectory);
            if(!rows.Any(t=>t.Peer==target.Peer && !t.Prefs.Muted && t.Issues.Contains(target.Issue))) {
                OpenInbox(this,new RoutedEventArgs());
                return;
            }
            ShowPage(Round);
            await Round.LocateAsync(target.Peer,target.Issue);
        } catch(Exception ex) {
            if(!closing) MessageBox.Show(this,ex.Message,"无法定位待办");
        } finally {openingActivity=false;}
    }

    private void ResetTray()
    {
        deadlineTimer.Stop();
        balloonTimer.Stop();
        if(notices.Current!=null) tray?.Dismiss();
        notices.Reset();
        if(tray!=null && tray.Ensure(TrayTip)) lastTip=TrayTip;
    }
    private void DetachTray()
    {
        Round.TablesChanged-=UpdateTray;
        balloonTimer.Stop();
        deadlineTimer.Stop();
        if(trayMenu!=null) trayMenu.IsOpen=false;
        tray?.Dispose();
        tray=null;
    }
    internal void EndSession()
    {
        closing=true;
        Round.SaveLocalState();
        DetachTray();
    }
}
