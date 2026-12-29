using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows;
using System.Windows.Interop;

namespace YuanTable;

// No real notification, approval or foreground application is touched here.
public partial class MainWindow
{
    // Opt-in, non-activating window. No messages, live core, or desktop input.
    internal static async Task ProbeTrayAsync()
    {
        var home=Directory.CreateTempSubdirectory("yuantable-tray-");
        var win=new MainWindow {ShowInTaskbar=false,ShowActivated=false,Opacity=0,
            WindowStartupLocation=WindowStartupLocation.Manual,Left=-30000,Top=-30000};
        try {
            win.Show();
            var hwnd=new WindowInteropHelper(win).Handle;
            using(var icon=new TrayIcon(win)) {
                if(!TrayIcon.HasIcon(hwnd)) throw new IOException("WPF window icon unavailable");
                bool linked=icon.Ensure("YuanTable");
                if(linked && !icon.Ensure("YuanTable · OK")) throw new IOException("Failed to refresh tray icon");
                Console.WriteLine(linked?"Native Shell_NotifyIconW add, version and update OK":"No shell registration in this desktop session");
            }
            var stub=new TestIcon();
            win.AttachTray(home.FullName,stub);
            win.Close();
            await System.Windows.Threading.Dispatcher.Yield();
            if(win.IsVisible || win.closing || stub.Closed) throw new IOException("Close failed to preserve the window");
            win.ShowWithoutActivation();
            if(!win.IsVisible || new WindowInteropHelper(win).Handle!=hwnd) throw new IOException("Restoring replaced the HWND");
            Console.WriteLine("Native WPF hidden-window close, restore and dispose OK");
        } finally {
            await win.StopAsync();
            win.Close();
            home.Delete(true);
        }
    }
    private sealed class TestIcon : ITrayIcon
    {
        internal List<(string Title,string Message)> Sent=[];
        internal bool Closed;
        internal int Dismissed;
        public event Action? ShowApp {add{} remove{}}
        public event Action? Menu {add{} remove{}}
        public event Action<bool>? BalloonClosed;
        public event Action? Lost {add{} remove{}}
        public void Finish()=>BalloonClosed?.Invoke(false);
        public bool Ensure(string tip)=>!Closed;
        public bool Notify(string title,string message) {Sent.Add((title,message));return true;}
        public void Dismiss()=>Dismissed++;
        public void Dispose()=>Closed=true;
    }
    internal static async Task CheckTrayAsync(string dir)
    {
        static void Check(bool ok,string what) {if(!ok) throw new IOException("Tray: "+what);}
        Check(Marshal.SizeOf<TrayIcon.Data>()==976,"NOTIFYICONDATAW layout");
        Check(TrayIcon.Fit(new string('a',61)+"😀x",63)==new string('a',61)+"…","surrogate in desktop title");
        Check(TrayIcon.Fit("a\r\nb\u0000c",63)=="a b c","control characters in title");
        using(var first=InstanceSignal.Open(dir)!) {
            Check(first!=null,"first instance");
            var signal=new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            first!.Listen(()=>signal.TrySetResult());
            using var other=InstanceSignal.Open(dir+"-other");
            Check(other!=null && InstanceSignal.Open(dir+Path.DirectorySeparatorChar)==null,"installation identity");
            await signal.Task.WaitAsync(TimeSpan.FromSeconds(4));
        }
        var old=new DeskIssue("approval","private command",4,Ticket:"old");
        var next=old with {Ticket="next"};
        var ask=new DeskIssue("card","待回答",5,Ticket:"question");
        var a=new RecentTable("a","同名桌",2,0,"private snippet","执行中",[old],4,"execute");
        var b=a with {Peer="b",Issues=[ask],Status="可继续"};
        var muted=b with {Prefs=new(Muted:true)};
        var queue=new TrayInbox();
        queue.Update([a,muted]);
        queue.Update([a,b]);
        Check(queue.Begin()==null && queue.Count==2,"restart or unmute replayed old alerts");
        queue.Update([]);
        queue.Update([b,a with {Issues=[old,old]}]);
        Check(queue.Begin()?.Issue==old && queue.Count==2,"approval priority and duplicate rows");
        queue.Update([b,a with {Issues=[next]}]);
        Check(!queue.IsLive(queue.Current!) && queue.Begin()==null,"stale balloon must retain its original target");
        queue.End();
        Check(queue.Begin()?.Issue==next,"replacement on the same task needs a new notice");
        queue.Update([muted,a with {Issues=[next]}]);
        queue.End();
        Check(queue.Begin()==null,"queued alert after mute");
        queue.Update([a with {Issues=[new("running","运行"),new("waiting","等待"),new("pause","暂停"),
            new("request","待派发"),new("request","待回传")]}]);
        Check(queue.Begin()==null && queue.Count==0,"routine progress notified");
        Check(TrayInbox.ExitRows([a with {Background=true,Issues=[]},b with {Coordinating=true,Issues=[]}]).Length==2,
            "hidden meeting or idle coordination was lost on exit");
        var inbox=new DeskInbox(new RecentTable[]{a,a,b});
        Check(DeskInbox.Targets([a,a,b]).Length==2 && inbox.Items.Items.Count==1,"deduplication must include desk identity");
        var exit=new DeskInbox(TrayInbox.ExitRows([a,b]));
        Check(exit.Quit.IsVisible==false && exit.Quit.Visibility==Visibility.Visible &&
            exit.Selection==null && exit.DialogResult==null,"exit confirmation must start undecided");
        var panel=new ApprovalPanel {Visibility=Visibility.Collapsed};
        var card=new ApprovalPanel.Card("c","m",4,"name","codex","s","Bash","private command","root",
            DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()+60000,Ticket:"next");
        panel.Update("a",[card]);
        panel.Open(4,"old");
        Check(!panel.IsOpen,"an old link displayed a new command");
        panel.Open(4,"next");
        Check(panel.IsOpen && panel.Command.Text=="private command","live approval link");
        panel.Update(null,[]);
        new DeskPreferences(Muted:true).Write(dir,"a");
        var hidden=RecentTable.Read(JsonSerializer.SerializeToElement(new[]{
            new{b.Peer,b.Title,b.Count,b.Updated,b.Snippet,b.Status,b.Issues,b.PostCount,b.Mode,Background=true,MutePeer="a"}
        }),dir);
        Check(hidden[0].Prefs.Muted && RecentTable.Messages(hidden).Length==0,"private child DND");
        var icon=new TestIcon();
        var main=new MainWindow {ShowInTaskbar=false,ShowActivated=false};
        main.AttachTray(dir,icon);
        try {
            await main.StartAsync(dir);
            Check(main.online && main.HideToTray() && !main.closing && !main.IsVisible,"hide disconnected the core");
            var data=await main.client!.SendAsync(new{op="hello"});
            Check(data.GetProperty("version").GetInt32()==1,"no live core behind tray");
            main.UpdateTray([a]);
            main.UpdateTray([a]);
            Check(icon.Sent.Count==1 && !icon.Sent[0].Message.Contains("private") &&
                !icon.Sent[0].Title.Contains("private") && icon.Sent[0].Message.Contains("#4"),"privacy or repeated alert");
            main.ChangeTray(new(false,false));
            Check(icon.Dismissed==1 && !main.HideToTray(),"disable and cancel");
            icon.Finish();
            main.UpdateTray([a,b]);
            Check(icon.Sent.Count==1,"disabled system notifications");
        } finally { await main.StopAsync(); }
        Check(icon.Closed,"left an icon behind");
        var again=new MainWindow {ShowInTaskbar=false,ShowActivated=false};
        again.AttachTray(dir,new TestIcon());
        Check(again.traySettings==new TraySettings(false,false),"settings did not survive restart");
        await again.StopAsync();
        Console.WriteLine("Tray: isolation, duplicate suppression, shutdown review and approval identity OK");
    }
}

public partial class RoundView
{
    internal async Task CheckWorkDraftsAsync()
    {
        static void Check(bool ok,string what) {if(!ok) throw new IOException("Work drafts: "+what);}
        var state=await Request(new{op="round.status",peer});
        RoundView Open(State snapshot) {
            var fresh=new RoundView {client=client};
            fresh.Display(snapshot);
            return fresh;
        }
        var path=PadPath(peer!);
        Check(!File.Exists(path),"clean desk unexpectedly contains drafts");
        var one=Open(state);
        one.channelText.Text="@1 聊天未发";
        one.SwitchChannel(Channel.Directive);
        one.channelText.Text="前一项指令";
        one.CurrentChannelDraft.Number=700;
        one.CurrentChannelDraft.Job="secret-task-handle";
        one.ActivateQuickOrders();
        one.QuickInput.Text="@1 任务草稿";
        one.QuickScope.Text="只能看";
        one.QuickAcceptance.Text="需说明";
        one.QuickPolicy.SelectedIndex=2;
        one.QuickReview.IsChecked=true;
        one.QuickRepo.Text=@"X:\secret-target";
        one.WorkPanel.ImportForms(peer!,[new("task","未派任务","手工范围","手工验收","6"),
            new("requests","未发请求","范围","验收","3"),new("board","未保存决定","","","6")]);
        one.SaveLocalState();
        var saved=File.ReadAllText(path);
        Check(!saved.Contains("secret-") && !saved.Contains("Policy") && !saved.Contains("Approval") &&
            !saved.Contains("Token") && !saved.Contains("MessageId"),"restored stale capability or path");
        var two=Open(state);
        Check(two.channelText.Text=="@1 聊天未发" && two.CurrentChannelDraft.Keys.SequenceEqual([chosen[0].Key]),
            "chat identity");
        two.SwitchChannel(Channel.Directive);
        Check(two.channelText.Text=="前一项指令" && !two.channelPreview.IsEnabled &&
            two.CurrentChannelDraft.Job==null && two.recipients.Text.Contains("700"),"old directive became broadcast");
        two.ActivateQuickOrders();
        Check(two.QuickInput.Text.Contains("任务草稿") && two.QuickPolicy.SelectedIndex==0 &&
            two.QuickReview.IsChecked!=true && two.QuickRepo.Text=="" && two.QuickScope.Text=="只能看" &&
            two.QuickAcceptance.Text=="需说明" && two.WorkPanel.ExportForms(peer!).Length==3,
            "text and grants were not separated");
        var reordered=Open(state with {Selected=state.Selected.Reverse().ToArray()});
        Check(!reordered.channelPreview.IsEnabled && reordered.recipients.Text.Contains("重新"),"seat number rebound");
        reordered.workSave.Stop();
        two.channelDrafts[(peer!,Channel.Chat)].Batch="already";
        two.TrackQueuedDraft("sent",true);
        two.FlushWorkDrafts();
        var posted=state.Posts.First(x=>x.Author=="user") with {BatchId="already",QueueId="sent",Withdrawn=false};
        var three=Open(state with {Posts=[..state.Posts,posted with {Number=state.Posts.Length+1}]});
        Check(three.channelText.Text=="" && three.QuickInput.Text=="" &&
            three.WorkPanel.ExportForms(peer!).Length==3,"sent queue restored as another unsent order");
        three.workSave.Stop();
        File.WriteAllText(path,"{");
        var bad=Open(state);
        bad.channelText.Text="临时保留";
        bad.FlushWorkDrafts();
        Check(bad.DraftWriteFailed && File.ReadAllText(path)=="{","a malformed draft was overwritten");
        File.Delete(path);
        Console.WriteLine("Work drafts: restart, recipient change, delivery reconciliation and corrupt-file guard OK");
    }
}
