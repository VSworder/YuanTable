using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;

namespace YuanTable;

// Local UI state alone. Never restore a preview token, budget grant or read receipt from here.
internal record DeskPreferences(bool Pinned=false,bool Muted=false,int Seen=0,double? Offset=null,
                                RoundView.AgendaDraft? Agenda=null,bool Open=false)
{
    private static string Location(string root,string peer)=>Path.Combine(root,"round-view",
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(peer)))+".json");

    internal static DeskPreferences Read(string root,string peer)
    {
        var path=Location(root,peer);
        if(!File.Exists(path)) return new();
        return JsonSerializer.Deserialize<DeskPreferences>(File.ReadAllText(path)) ??
            throw new InvalidDataException("本桌显示设置为空。");
    }
    internal void Write(string root,string peer)
    {
        WriteJson(Location(root,peer),this);
    }
    internal static void WriteJson<T>(string path,T settings)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var temp=path+"."+Guid.NewGuid().ToString("N")+".tmp";
        try {
            File.WriteAllText(temp,JsonSerializer.Serialize(settings));
            File.Move(temp,path,true);
        } finally { if(File.Exists(temp)) File.Delete(temp); }
    }
}

internal record RecentTable(string Peer,string Title,int Count,long Updated,string Snippet,string Status,
                            DeskIssue[] Issues,int PostCount,string Mode)
{
    public DeskPreferences Prefs {get;init;}=new();
    public bool Pinned=>Prefs.Pinned;
    public bool Running=>Issues.Any(i=>i.Kind is "running" or "waiting" or "approval") || Status is "排队中" or "讨论中" or "执行中";
    public bool Urgent=>Status=="待核对" || Issues.Any(i=>i.Kind is not ("running" or "waiting" or "pause"));
    public string Summary=>Snippet.Length==0?"还没有公开消息":Snippet.ReplaceLineEndings(" ");
    public string Badge=>Prefs.Muted?"静音":PostCount>Prefs.Seen?$"{PostCount-Prefs.Seen} 未读":"";
    public string Detail=>(Pinned?"置顶 · ":"")+(Issues.FirstOrDefault(i=>i.Kind=="approval")?.Label??Issues.FirstOrDefault()?.Label??Status)+$" · {Count} 席";
    public Brush Color=>Urgent?Brushes.SandyBrown:Brushes.LightSlateGray;
    public static RecentTable[] Read(JsonElement data,string root)
    {
        var rows=data.Deserialize<RecentTable[]>(new JsonSerializerOptions {PropertyNameCaseInsensitive=true})
            ?? throw new InvalidDataException("缺少圆桌列表");
        return rows.Select(t=>{
            try { return t with {Prefs=DeskPreferences.Read(root,t.Peer)}; }
            catch(Exception ex) when(ex is IOException or UnauthorizedAccessException or JsonException) {
                return t with {Issues=[new("settings","显示设置损坏"),..t.Issues]};
            }
        }).OrderByDescending(t=>t.Pinned).ToArray();
    }
}

public partial class RoundView
{
    private RecentTable[] shelfRows=[];
    private int shelfVersion,findIndex;
    private bool updatingShelf,settingsOpen,deskReadError;
    private DeskPreferences deskPrefs=new();
    private string? pinnedTopic;
    private sealed record ColumnWidths(double? Left=null,double? Right=null);
    private ColumnWidths widths=new();
    private string? widthsFile;
    private double dividerStart;

    private void LoadWidths(string root)
    {
        var path=Path.Combine(root,"round-view","columns.json");
        if(widthsFile==path) return;
        widthsFile=path;
        widths=new();
        try {
            if(!File.Exists(path)) return;
            var saved=JsonSerializer.Deserialize<ColumnWidths>(File.ReadAllText(path));
            if(saved==null || saved.Left is double l && (!double.IsFinite(l) || l<=0) ||
               saved.Right is double r && (!double.IsFinite(r) || r<=0))
                throw new InvalidDataException("栏宽设置无效。");
            widths=saved;
        } catch(Exception ex) when(ex is IOException or UnauthorizedAccessException or JsonException or InvalidDataException) {
            widthsFile=null;
            IndexErrors.Text="栏宽设置读取失败，本次使用默认宽度并保留原件。"+ex.Message;
        }
    }

    private void LoadDesk(string table,string? nextMode)
    {
        LoadWidths(client!.DataDirectory);
        deskReadError=false;
        try { deskPrefs=DeskPreferences.Read(client!.DataDirectory,table); }
        catch(Exception ex) when(ex is IOException or UnauthorizedAccessException or JsonException) {
            deskPrefs=new();
            deskReadError=true;
            IndexErrors.Text="本桌显示设置读取失败，保留原件。"+ex.Message;
        }
        PinTable.IsChecked=deskPrefs.Pinned;
        MuteTable.IsChecked=deskPrefs.Muted;
        settingsOpen=deskPrefs.Open || nextMode=="execute";
    }
    private void SaveDesk()
    {
        if(peer==null || client==null || deskReadError || chosen.Count<2) return;
        // Drafts share the scroll position but never count as unread public messages.
        double remaining=Scroll.ScrollableHeight-Scroll.VerticalOffset;
        bool atEnd=remaining<40;
        double draftHeight=StagedPane.Visibility==Visibility.Visible?StagedPane.ActualHeight:0;
        var seen=remaining-draftHeight<40?Feed.Items.Count:deskPrefs.Seen;
        var next=new DeskPreferences(PinTable.IsChecked==true,MuteTable.IsChecked==true,seen,
            atEnd?null:Scroll.VerticalOffset,CaptureAgenda(),settingsOpen);
        try { next.Write(client.DataDirectory,peer); deskPrefs=next; }
        catch(Exception ex) when(ex is IOException or UnauthorizedAccessException or JsonException) {
            IndexErrors.Text="本桌显示设置未保存。"+ex.Message;
        }
    }
    internal void SaveLocalState()
    {
        FlushComposer();
        RememberDraft();
    }
    private void RestoreLocation()
    {
        if(deskPrefs.Offset is not double offset) return;
        var table=peer;
        Dispatcher.InvokeAsync(()=>{
            if(peer==table) Scroll.ScrollToVerticalOffset(offset);
        },DispatcherPriority.Loaded);
    }
    private void LayoutDesks()
    {
        bool creating=peer==null;
        bool narrow=Body.ActualWidth<1070;
        bool show=!creating && settingsOpen;
        bool expanded=show && BoardExpanded;
        ShelfDivider.Visibility=Shown(!creating);
        SettingsDivider.Visibility=Shown(show);
        if(!ShelfDivider.IsDragging && !SettingsDivider.IsDragging) {
            // Only constrain the displayed widths. Never save the result of a window resize.
            const double minLeft=144;
            double minRight=expanded?340:300, minMiddle=expanded?400:440;
            double available=Math.Max(minLeft+(show?minRight:0),Body.ActualWidth-minMiddle);
            double right=show?Math.Clamp(widths.Right??(expanded?400:320),minRight,available-minLeft):0;
            double autoLeft=narrow?(show?Math.Clamp(Body.ActualWidth-815,minLeft,198):198):224;
            double left=Math.Clamp(widths.Left??autoLeft,minLeft,available-right);
            SideColumn.MinWidth=creating?0:minLeft;
            SideColumn.MaxWidth=creating?double.PositiveInfinity:available-right;
            SettingsColumn.MinWidth=show?minRight:0;
            SettingsColumn.MaxWidth=show?available-left:0;
            SideColumn.Width=creating?new GridLength(0.85,GridUnitType.Star):new GridLength(left);
            SettingsColumn.Width=new GridLength(right);
        }
        Shelf.Visibility=DeskControls.Visibility=DeskOptions.Visibility=Shown(!creating);
        SeatsFrame.Visibility=Shown(creating || show);
        Grid.SetColumn(SeatsFrame,creating || expanded?1:2);
        MoveConversation(expanded);
        // Leave room for messages even when approval, wait and chat strips coexist.
        ComposerFrame.MaxHeight=mode=="execute" && Body.ActualHeight>0?Math.Max(220,Body.ActualHeight-136):double.PositiveInfinity;
        SettingsToggle.Content=expanded?"聊天居中":show?"收起设置":mode=="execute"?"本桌任务":"本桌设置";
    }
    private ColumnDefinition DividerColumn(object sender)=>sender==ShelfDivider?SideColumn:SettingsColumn;
    private void SetDeskWidth(object sender,double? value)
    {
        if(peer==null || sender==SettingsDivider && !settingsOpen) return;
        widths=sender==ShelfDivider?widths with {Left=value}:widths with {Right=value};
        LayoutDesks();
        if(widthsFile==null) return;
        try { DeskPreferences.WriteJson(widthsFile,widths); }
        catch(Exception ex) when(ex is IOException or UnauthorizedAccessException) {
            IndexErrors.Text="栏宽只在本次使用中生效，保存失败。"+ex.Message;
        }
    }
    // Keep the visible messages live. Giving off-screen presenters their current
    // width lets WPF reuse the layout of their FlowDocuments during the drag.
    private readonly List<FrameworkElement> heldRows=[];
    private FrameworkElement? readingRow;
    private double readingFraction;
    private bool readingEnd;
    private void DividerStarted(object sender,DragStartedEventArgs e)
    {
        dividerStart=DividerColumn(sender).Width.Value;
        readingEnd=Scroll.ScrollableHeight-Scroll.VerticalOffset<40;
        readingRow=null;
        if(Scroll.ViewportHeight<=0) return;
        HoldOffscreenRows(Feed);
        if(StagedPane.Visibility==Visibility.Visible) HoldOffscreenRows(StagedMessages);
    }
    private void HoldOffscreenRows(ItemsControl items)
    {
        if(!items.IsArrangeValid) return;
        for(int i=0;i<items.Items.Count;i++) {
            if(items.ItemContainerGenerator.ContainerFromIndex(i) is not FrameworkElement row ||
               !row.IsArrangeValid || row.ActualWidth<=0 || row.ActualHeight<=0) continue;
            double y=row.TranslatePoint(new Point(),Scroll).Y;
            if(y+row.ActualHeight>0 && y<Scroll.ViewportHeight) {
                if(readingRow==null) {
                    readingRow=row;
                    readingFraction=-y/row.ActualHeight;
                }
            } else if(row.ReadLocalValue(WidthProperty)==DependencyProperty.UnsetValue) {
                heldRows.Add(row);
                row.Width=row.ActualWidth;
            }
        }
    }
    private void DividerFinished(object sender,DragCompletedEventArgs e)
    {
        foreach(var row in heldRows) row.ClearValue(WidthProperty);
        heldRows.Clear();
        var anchor=readingRow;
        readingRow=null;
        var value=DividerColumn(sender).Width.Value;
        if(e.Canceled || value==dividerStart) LayoutDesks();
        else SetDeskWidth(sender,value);
        if(anchor==null || !Scroll.IsAncestorOf(anchor)) return;
        if(readingEnd) Scroll.ScrollToEnd();
        else {
            // Reflow once before restoring the point in the first visible message.
            Scroll.UpdateLayout();
            if(Scroll.IsAncestorOf(anchor))
                Scroll.ScrollToVerticalOffset(Scroll.VerticalOffset+anchor.TranslatePoint(new Point(),Scroll).Y+
                                              readingFraction*anchor.ActualHeight);
        }
    }
    private void DividerReset(object sender,MouseButtonEventArgs e)
    {
        if(e.ChangedButton!=MouseButton.Left) return;
        e.Handled=true;
        SetDeskWidth(sender,null);
    }
    private void DividerKey(object sender,KeyEventArgs e)
    {
        if(e.Key is not (Key.Left or Key.Right) || ((GridSplitter)sender).IsDragging) return;
        e.Handled=true;
        var column=DividerColumn(sender);
        var delta=((GridSplitter)sender).KeyboardIncrement*((e.Key==Key.Right)==(sender==ShelfDivider)?1:-1);
        var next=Math.Clamp(column.Width.Value+delta,column.MinWidth,column.MaxWidth);
        if(next!=column.Width.Value) SetDeskWidth(sender,next);
    }
    private void SettingsClicked(object sender,RoutedEventArgs e)
    {
        if(BoardExpanded) {
            ExpandBoard(false);
            return;
        }
        settingsOpen=!settingsOpen;
        LayoutDesks();
        BoardButtons();
    }
    private void PreferencesClicked(object sender,RoutedEventArgs e)
    {
        SaveDesk();
        RenderShelf();
    }
    private void UpdateAccess()
    {
        Access.IsEnabled=!AnyActive && Refresh.IsEnabled;
        Access.ToolTip=AnyActive?"有圆桌正在运行或排队，结束后可调整本机接入。":"查看接入状态，确认安装或管理反重力组件";
    }
    private async Task RefreshShelfAsync()
    {
        var connection=client;
        var stamp=++shelfVersion;
        if(connection==null) return;
        try {
            var result=await connection.SendAsync(new {op="round.recent"});
            if(connection!=client || stamp!=shelfVersion) return;
            shelfRows=RecentTable.Read(result,connection.DataDirectory);
            AnyActive=Visibility==Visibility.Visible && Active || shelfRows.Any(t=>t.Running);
            TablesChanged?.Invoke(shelfRows);
            UpdateAccess();
            RenderShelf();
        } catch(Exception error) {
            if(connection==client && stamp==shelfVersion) Status.Text="圆桌列表刷新失败。"+error.Message;
        }
    }
    private void RenderShelf()
    {
        updatingShelf=true;
        try {
            var query=DeskFilter.Text.Trim();
            DeskFilterHint.Visibility=Shown(query.Length==0);
            var rows=shelfRows.Where(r=>(r.Title+" "+r.Summary).Contains(query,StringComparison.OrdinalIgnoreCase))
                .Select(r=>r.Peer==peer?r with {Prefs=deskPrefs with { Seen=r.PostCount }}:r)
                .OrderByDescending(r=>r.Pinned).ThenByDescending(r=>r.Updated).ToArray();
            bool changedDesk=(DeskList.SelectedItem as RecentTable)?.Peer!=peer;
            DeskList.ItemsSource=rows;
            DeskList.SelectedItem=rows.FirstOrDefault(r=>r.Peer==peer);
            if(changedDesk && DeskList.SelectedItem!=null) DeskList.ScrollIntoView(DeskList.SelectedItem);
        } finally { updatingShelf=false; }
    }
    private void DeskFilterChanged(object sender,TextChangedEventArgs e)
    {
        if(IsInitialized) RenderShelf();
    }
    private async void DeskSelected(object sender,SelectionChangedEventArgs e)
    {
        if(updatingShelf || DeskList.SelectedItem is not RecentTable row || row.Peer==peer) return;
        if(!DeskList.IsEnabled || busy || peer!=null && edit!=null) { RenderShelf(); return; }
        await LoadAsync(row.Peer);
    }
    private void NavigationButtons(bool canEdit,bool naming)
    {
        LayoutDesks();
        ShelfContacts.IsEnabled=canEdit && !naming;
        DeskList.IsEnabled=ShelfNew.IsEnabled=ShelfInbox.IsEnabled=client!=null && !busy && !naming;
        DeskList.ToolTip=Active?"切桌后本桌继续运行。共用的原会话按顺序接话。":null;
        PinTable.IsEnabled=MuteTable.IsEnabled=!deskReadError;
        UpdateHeader();
    }
    private void UpdateHeader()
    {
        if(!IsInitialized) return;
        HeaderBudget.Visibility=Shown(peer!=null && mode!="execute");
        if(peer==null || mode=="execute") return;
        string history=History.SelectedItem?.ToString()??"核对补收范围";
        bool current=budget!=null && (Active || pending || Continue.IsChecked==true || CanContinueAuto);
        string count=current && budget!=null
            ?$"已用 {budget.Used}/{budget.Limit} 次 · 剩余 {budget.Limit-budget.Used} 次"
            :$"上限 {TotalLimit.Text} 次";
        HeaderBudget.Text=count+"　·　"+history;
        HeaderBudget.ToolTip=BudgetInfo.Text+"\n"+Sub.Text+"\n"+history;
    }

    internal async Task LocateAsync(string table,DeskIssue issue)
    {
        // A background refresh may have started while the inbox was open.
        // Wait for it before resolving the selected desk and its live card.
        var connection=client;
        while(refreshingDesk!=null) await refreshingDesk.Task;
        if(client==null || client!=connection || Visibility!=Visibility.Visible) return;
        if(peer!=table || !timer.IsEnabled) await LoadAsync(table);
        if(peer!=table || busy || client==null || edit!=null) return;
        switch(issue.Kind) {
            case "approval" when issue.Number!=null:
                Approvals.Open(issue.Number);
                if(!Approvals.IsOpen) Status.Text="审批已处理或状态有变，请核对当前任务。";
                Buttons();
                return;
            case "decision" when manualDecision:
                OpenDiscussionCard(); return;
            case "card" when activeDiscussionCard!=null && activeDiscussionCard.Source==issue.Number:
                OpenDiscussionCard(); return;
            case "receipt" when pending && !Parallel && !Active:
                await Run(()=>InspectAsync(null)); return;
            case "execution":
                if(issue.MessageId!=null) {
                    if(sideChats.Any(x=>x.MessageId==issue.MessageId && x.Number==issue.Number && !x.Active))
                        await Run(()=>InspectAsync(issue.MessageId));
                    else Status.Text="聊天回执已变化，请查看本桌最新状态。";
                    return;
                }
                if(executions.FirstOrDefault(x=>x.InputNumber==issue.Number && !x.Active) is { } job)
                    await Run(()=>InspectAsync(job.Id));
                else Status.Text="任务状态已变化，请查看本桌进度。";
                return;
            case "edits": OpenWork("edits"); return;
            case "request":
                await Run(()=>OpenWorkAsync("requests",issue.Request)); return;
            case "batch" when Batches.IsEnabled:
                BatchesClicked(Batches,new RoutedEventArgs()); return;
            case "batch": Status.Text="请先结束在途任务、核对回执，再到执行模式查看 Git 批次。"; break;
            case "decision" or "card": Status.Text="问题已处理或发生变化，请查看最新发言。"; return;
            case "pause": FocusComposer(); break;
            case "waiting":
                if(waiting.Length==0) Status.Text="排队状态已变化，请查看本桌进度。";
                else QueueStrip.ScrollToTop();
                return;
            case "interrupted": Scroll.ScrollToEnd(); return;
            case "running" when !Parallel: Scroll.ScrollToEnd(); return;
        }
        settingsOpen=true;
        LayoutDesks();
    }
    private void UpdateTopic(Post[] posts)
    {
        pinnedTopic=posts.LastOrDefault(p=>p.StartsTopic)?.TopicLabel;
        PinnedTopic.Text=pinnedTopic??"";
        PinnedTopic.ToolTip=pinnedTopic;
        PinnedTopic.Visibility=Shown(mode=="topic" && pinnedTopic!=null);
        findIndex=0;
        FindCount.Text="";
    }
    private void FindClicked(object sender,RoutedEventArgs e)
    {
        bool open=FindBar.Visibility!=Visibility.Visible;
        FindBar.Visibility=Shown(open);
        if(open) {FindText.Focus();FindText.SelectAll();}
    }
    private void FindReset(object sender,TextChangedEventArgs e)
    {
        findIndex=0;
        if(IsInitialized) FindCount.Text="";
    }
    private void FindKeyDown(object sender,KeyEventArgs e)
    {
        if(e.Key==Key.Enter) {e.Handled=true;FindNext(sender,e);}
        if(e.Key==Key.Escape) {e.Handled=true;FindClicked(sender,e);}
    }
    private void FindNext(object sender,RoutedEventArgs e)
    {
        var query=FindText.Text.Trim();
        var matches=Feed.Items.Cast<Post>().Where(p=>!p.Withdrawn && query!="" &&
            (p.Heading+" "+p.Text).Contains(query,StringComparison.OrdinalIgnoreCase)).Reverse().ToArray();
        if(matches.Length==0) {FindCount.Text="无匹配";return;}
        int index=findIndex++%matches.Length;
        JumpPost(matches[index].Number);
        FindCount.Text=$"{index+1} / {matches.Length}";
        FindText.Focus();
    }
    private void CorrectClicked(object sender,RoutedEventArgs e)
    {
        if(sender is not Button {Tag:int number} || Active || busy || readOnly || mode=="execute" || pending) {
            Status.Text="请在可发言的闲聊或议题中追加更正。";return;
        }
        if(!quotes.Contains(number)) {
            if(quotes.Count>=8) {Status.Text="最多选 8 条原话。";return;}
            quotes.Add(number);
        }
        UpdateQuote();
        if(!Draft.Text.Contains($"更正 #{number}　"))
            Draft.AppendText((Draft.Text.Length==0?"":"\n")+$"更正 #{number}　");
        Draft.CaretIndex=Draft.Text.Length;
        Draft.Focus();
    }
}
