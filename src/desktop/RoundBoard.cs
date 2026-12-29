using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;

namespace YuanTable;

public partial class RoundView
{
    // Directives are anchored to a post for display only. They do not get a
    // post number, appear in references or advance the public feed cursor.
    private record DirectiveTarget(string Key,string Label,string? MessageId,int? Number,string Status,string? Detail)
    {
        public string Summary=>(Number>0?$"#{Number}　":"")+Label+"　·　"+Status;
    }
    private record Directive(string Id,string Text,int After,long Time,DirectiveTarget[] Targets)
    {
        public string Clock=>DateTimeOffset.FromUnixTimeMilliseconds(Time).LocalDateTime.ToString("MM-dd HH:mm");
    }
    private Directive[] displayedCommands=[];
    private bool CommandsChanged(State state)
    {
        var next=state.Directives??[];
        return next.Length!=displayedCommands.Length || next.Where((row,i)=>{
            var old=displayedCommands[i];
            return old!=(row with {Targets=old.Targets}) || !old.Targets.SequenceEqual(row.Targets);
        }).Any();
    }
    private CooperationWindow.Outcome? latestOutcome;
    private static CooperationWindow.Outcome? CurrentOutcome(State state)
    {
        var info=state.Cooperation;
        if(state.Outcomes?.LastOrDefault() is not { } card || !card.Matches(info))return null;
        return card with {Current=true,Info=info,Busy=state.Active || state.Pending || info?.Live==true,
            ReadOnly=state.ReadOnly,OutsideExecution=state.Mode!="execute"};
    }
    private async void ReviewOutcomeClicked(object sender,RoutedEventArgs e)
    {
        if(sender is not Button {DataContext:CooperationWindow.Outcome item})return;
        if(mode!="execute" || readOnly) {
            Status.Text=readOnly?"本桌只读，请先核对缺席成员。":"请回执行模式查看成果。";return;
        }
        if(item.Archived) {
            await Run(async()=>{
                if(client==null || peer==null)return;
                string table=peer;
                var data=await client.SendAsync(new{op="round.coop.archive",peer=table,archive=item.Plan,
                    card=item.Stamp,version=item.Version});
                if(peer!=table || mode!="execute" || readOnly)return;
                var viewer=new CooperationWindow(client.SendAsync,table,deskTitle,data,archive:true){Owner=Window.GetWindow(this)};
                viewer.ShowWorkspace(Body);
            });
            return;
        }
        if(!item.Current || !item.SameVersion(latestOutcome)) {Status.Text="成果已变化，请核对最新版本。";return;}
        await ShowPlanAsync(item);
    }
    private Post[] WithCommands(State state)
    {
        displayedCommands=state.Directives??[];
        if(displayedCommands.Length==0 && state.Outcomes is not {Length:>0}) return state.Posts;
        var cards=displayedCommands.ToLookup(c=>c.After);
        // An unchanged delivery can have the same stamp across plan revisions.
        var all=state.Outcomes??[];
        var outcomes=all.Select((c,i)=>i==all.Length-1 && latestOutcome is { } current && c.SameVersion(current)
            ?current:c with {Current=false,Historical=true,ReadOnly=state.ReadOnly,OutsideExecution=state.Mode!="execute"})
            .ToLookup(c=>c.After);
        return state.Posts.Select(p=>cards.Contains(p.Number)||outcomes.Contains(p.Number)?
            p with {Commands=cards[p.Number].ToArray(),Outcomes=outcomes[p.Number].ToArray()}:p).ToArray();
    }

    private record TaskRow(int Number,string Owner,string Goal,string Status,bool Attention)
    {
        public string Heading=>$"#{Number}　{Owner}";
        public string ShortGoal=>Goal.Split('\n',2)[0].Trim();
        public Brush Color=>Attention?Brushes.SandyBrown:Brushes.Turquoise;
    }
    private record Fact(string Label,string Text,bool Plain=true);
    private string? boardDesk;
    private bool boardExpanded,settingTasks;
    private int? boardSelection;
    private int detailVersion;
    private TaskRow[] taskRows=[];
    private Post[] boardPosts=[];
    private Directive[] directives=[];
    private bool BoardExpanded=>boardExpanded && peer!=null && peer==boardDesk && mode=="execute" && edit==null;
    private int? SelectedOrderNumber=>peer==boardDesk?boardSelection:null;
    private Execution? SelectedOrderTarget=>executions.FirstOrDefault(e=>
        e.InputNumber==SelectedOrderNumber && e.Active && !e.Stopping);

    private void RefreshBoard(State state)
    {
        if(boardDesk!=peer) {
            boardDesk=peer;
            boardExpanded=false;
            boardSelection=null;
            taskRows=[];
            ++detailVersion;
        }
        boardPosts=state.Posts;
        directives=state.Directives??[];
        if(mode!="execute" || peer==null) return;
        var answered=boardPosts.Where(p=>!p.Withdrawn && p.ReplyTo!=null).Select(p=>p.ReplyTo).ToHashSet();
        var warnings=boardPosts.Where(p=>p.HasCommandNotice).Select(p=>p.ReplyTo).ToHashSet();
        var approvals=(state.Approvals??[]).Where(MatchesExecution).Select(c=>c.InputNumber).ToHashSet();
        var checks=editRows.Where(r=>r.CanCheck).Select(r=>r.InputNumber).ToHashSet();
        var rows=boardPosts.Where(p=>p.Author=="user" && p.Private && !p.Withdrawn &&
                p.Kind is "task" or "dispatch" or "return" or "help").Reverse().Select(p=>{
            var job=executions.FirstOrDefault(x=>x.InputNumber==p.Number);
            var board=workBoard.FirstOrDefault(x=>x.Number==p.Number);
            var status=approvals.Contains(p.Number)?"待审批":board?.Cycle==true?"循环等待":
                job?.Status??(checks.Contains(p.Number)?"待核对编辑权":warnings.Contains(p.Number)?"已回复 · 命令提示":board?.State??
                (answered.Contains(p.Number)?"已收到回报":"未见回报"));
            return new TaskRow(p.Number,p.RespondingTo??job?.Label??board?.Label??"原席位",
                job?.Goal??p.Text,status,approvals.Contains(p.Number) || checks.Contains(p.Number) ||
                job is {Active:false} || board?.Cycle==true || warnings.Contains(p.Number));
        }).OrderByDescending(t=>t.Attention).ThenByDescending(t=>executions.Any(e=>e.InputNumber==t.Number)).ToArray();
        if(!taskRows.SequenceEqual(rows) || TaskList.ItemsSource!=taskRows) {
            settingTasks=true;
            try {
                taskRows=rows;
                TaskList.ItemsSource=taskRows;
                TaskList.SelectedItem=taskRows.FirstOrDefault(t=>t.Number==boardSelection);
            } finally { settingTasks=false; }
        }
        TaskSummary.Text=taskRows.Length==0?"本桌任务":$"本桌任务　{taskRows.Length}";
        TaskList.Visibility=Shown(taskRows.Length>0);
        NoTasks.Visibility=Shown(taskRows.Length==0);
        RefreshTaskDetail();
    }
    private void MoveConversation(bool expanded)
    {
        int column=expanded?2:1;
        if(Grid.GetColumn(Scroll)==column) return;
        // Keep the actual controls. Preserve the visible message and fraction,
        // since the same message usually wraps to more lines in the narrow pane.
        bool following=Scroll.ScrollableHeight-Scroll.VerticalOffset<40;
        var desk=peer;
        var anchor=following?null:Enumerable.Range(0,Feed.Items.Count)
            .Select(i=>Feed.ItemContainerGenerator.ContainerFromIndex(i) as FrameworkElement)
            .FirstOrDefault(r=>r is {IsArrangeValid:true,ActualHeight:>0} &&
                r.TranslatePoint(new Point(),Scroll).Y+r.ActualHeight>0);
        var fraction=anchor==null?0:-anchor.TranslatePoint(new Point(),Scroll).Y/anchor.ActualHeight;
        foreach(var control in new FrameworkElement[]{ConversationHeader,Scroll,Empty,QuickDrawer,ComposerFrame})
            Grid.SetColumn(control,column);
        ComposerFrame.Padding=expanded?new Thickness(10,0,10,10):new Thickness(14,0,14,12);
        ConversationHeader.Padding=expanded?new Thickness(12,9,12,9):new Thickness(19,9,19,9);
        Dispatcher.InvokeAsync(()=>{
            if(desk!=peer || Grid.GetColumn(Scroll)!=column) return;
            if(following) Scroll.ScrollToEnd();
            else if(anchor!=null && Scroll.IsAncestorOf(anchor))
                Scroll.ScrollToVerticalOffset(Scroll.VerticalOffset+anchor.TranslatePoint(new Point(),Scroll).Y+
                    fraction*anchor.ActualHeight);
        },DispatcherPriority.Loaded);
    }
    private void BoardButtons()
    {
        var visible=peer!=null && mode=="execute" && edit==null;
        bool expanded=visible && BoardExpanded;
        var detail=expanded && TaskList.SelectedItem!=null;
        BoardHeader.Visibility=TaskBoard.Visibility=Shown(visible);
        CollapseDesk.Visibility=Visibility.Collapsed;
        MemberHeight.Height=expanded?new GridLength(0):new GridLength(1,GridUnitType.Star);
        TaskHeight.Height=visible?new GridLength(expanded?1:taskRows.Length==0?0.3:0.9,GridUnitType.Star):new GridLength(0);
        TaskListHeight.Height=new GridLength(detail?0.4:1,GridUnitType.Star);
        TaskListHeight.MaxHeight=detail && taskRows.Length==1?62:double.PositiveInfinity;
        TaskDetailHeight.Height=detail?new GridLength(1,GridUnitType.Star):new GridLength(0);
        ExecutionScroll.Visibility=Shown(!expanded && Parallel);
        OrderScroll.Visibility=Shown(!expanded && !Parallel);
        TaskDetailScroll.Visibility=Shown(detail);
        ClearBoardSelection.Visibility=Shown(visible && SelectedOrderNumber!=null);
        SwapBoard.Content=expanded?"收起看板":"展开看板";
        BoardPauseNote.Visibility=Shown(visible && dispatchPaused);
        DispatchToggle.Content=dispatchPaused?"恢复派发":"全部暂停";
        DispatchToggle.ToolTip=dispatchPaused?"允许本桌再次派发，不会补发已取消的排队项。":
            "停止本桌新增派发，取消未投递排队。已送达的任务仍可能运行。";
        DispatchToggle.IsEnabled=client!=null && !busy && !readOnly;
        CompactDispatch.Visibility=Shown(visible && (!settingsOpen || bulletinOpen));
        CompactDispatch.IsEnabled=DispatchToggle.IsEnabled;
        if(visible) {
            // A serial call can temporarily disable seat editing. The board,
            // pause button and read-only task selection must remain accessible.
            Chooser.IsEnabled=!busy && client!=null && Body.IsEnabled;
            ExecutionTools.IsEnabled=!Active || Parallel;
        }
    }
    private void ExpandBoard(bool expanded)
    {
        if(peer==null || mode!="execute") return;
        settingsOpen=true;
        boardExpanded=expanded;
        if(expanded) RefreshTaskDetail();
        Buttons();
    }
    private void SwapBoardClicked(object sender,RoutedEventArgs e)=>ExpandBoard(!BoardExpanded);
    private void ReopenTask(object sender,MouseButtonEventArgs e)
    {
        if(!BoardExpanded && e.OriginalSource is DependencyObject hit &&
           ItemsControl.ContainerFromElement(TaskList,hit) is ListBoxItem {IsSelected:true}) {
            e.Handled=true;
            ExpandBoard(true);
        }
    }
    private void BoardListKey(object sender,KeyEventArgs e)
    {
        if(e.Key==Key.Enter && TaskList.SelectedItem!=null) {
            e.Handled=true;
            ExpandBoard(true);
        }
    }
    private void OpenBoardTask(object sender,RoutedEventArgs e)
    {
        if(sender is not Button {Tag:int number}) return;
        if(taskRows.FirstOrDefault(t=>t.Number==number) is not { } task) return;
        if(Equals(TaskList.SelectedItem,task)) ExpandBoard(true);
        else TaskList.SelectedItem=task;
    }
    private void BoardSelectionChanged(object sender,SelectionChangedEventArgs e)
    {
        if(settingTasks || peer==null || mode!="execute") return;
        boardSelection=(TaskList.SelectedItem as TaskRow)?.Number;
        TaskDetailScroll.ScrollToTop();
        ExpandBoard(boardSelection!=null || BoardExpanded);
    }
    private void ClearBoardClicked(object sender,RoutedEventArgs e)
    {
        boardSelection=null;
        TaskList.UnselectAll();
        Buttons();
    }
    private void RefreshTaskDetail()
    {
        int revision=++detailVersion;
        if(!BoardExpanded || TaskList.SelectedItem is not TaskRow row) return;
        var job=executions.FirstOrDefault(e=>e.InputNumber==row.Number);
        var board=workBoard.FirstOrDefault(w=>w.Number==row.Number);
        TaskDetailTitle.Text=row.Heading;
        TaskDetailStatus.Text=row.Status+(string.IsNullOrWhiteSpace(job?.Phase)?"":"　·　"+job.Phase);
        TaskControls.Visibility=Shown(job!=null);
        BoardStop.Tag=BoardRemind.Tag=BoardInspect.Tag=BoardRecover.Tag=job?.Id;
        BoardStop.Visibility=Shown(job is {Active:true,Stopping:false});
        BoardRemind.Visibility=Shown(!readOnly && job is {Active:true,Stopping:false,Reminder:not null});
        BoardInspect.Visibility=Shown(job is {Active:false});
        BoardRecover.Visibility=Shown(!readOnly && job is {Active:false});
        BoardDirectives.ItemsSource=directives.Where(d=>d.Targets.Any(t=>t.Number==row.Number)).ToArray();
        var facts=new List<Fact>();
        void Add(string label,string? text,bool plain=true) {
            if(!string.IsNullOrWhiteSpace(text)) facts.Add(new(label,text,plain));
        }
        if(board!=null) {
            Add("正在做",board.Activity);
            Add("预计交付",board.Output);
            Add("依赖",string.Join("\n",board.Waiting.Concat(board.Incoming)));
            Add("交付",string.Join("\n",board.Delivered));
        }
        var source=boardPosts.First(p=>p.Number==row.Number);
        Add("任务原文",source.Text);
        foreach(var record in editRows.Where(r=>r.InputNumber==row.Number)) {
            Add("编辑权 · "+record.Phase,string.Join("\n",record.Files));
            Add("提交权",string.Join("\n",record.GitFiles??[]));
            Add("已核实提交",string.Join("\n",record.Commits));
        }
        var reply=boardPosts.FirstOrDefault(p=>p.ReplyTo==row.Number && p.Private && !p.Withdrawn);
        if(reply?.HasCommandNotice==true) Add("命令提示",reply.CommandNotice);
        Add("执行回报",reply?.Text,false);
        TaskDetailRows.ItemsSource=facts.ToArray();
        if(!Active || Parallel) _=ReadTaskDetailAsync(revision,row,facts);
    }
    private async Task ReadTaskDetailAsync(int revision,TaskRow row,List<Fact> facts)
    {
        var desk=peer;
        try {
            var snapshot=await ReadWorkAsync();
            if(revision!=detailVersion || desk!=peer || !BoardExpanded) return;
            var report=snapshot.Reports.FirstOrDefault(r=>r.Number==row.Number);
            if(!string.IsNullOrEmpty(report?.Note)) facts.Add(new("回执核对",report.Note));
            var ticket=snapshot.Requests.FirstOrDefault(r=>r.Id==report?.RequestId);
            if(ticket!=null) {
                facts.Add(new(ticket.Id+" · 协作请求",ticket.Goal+"\n验收条件　"+ticket.Acceptance));
                foreach(var version in ticket.Versions)
                    facts.Add(new($"交付 v{version.Version}",version.Path+"\n"+version.Verification));
            }
        } catch(Exception error) {
            if(revision!=detailVersion || desk!=peer || !BoardExpanded) return;
            facts.Add(new("任务详情读取失败",error.Message));
        }
        TaskDetailRows.ItemsSource=facts;
    }
    private async void DispatchClicked(object sender,RoutedEventArgs e)
    {
        if(peer==null || mode!="execute" || busy || readOnly || !Body.IsEnabled) return;
        var desk=peer;
        bool pause=!dispatchPaused;
        var prompt=pause?"停止本桌新增派发，取消本桌尚未投递的排队项。已送达的操作可能继续，请逐项核对在途任务。":
            "允许本桌再次派发。原先取消的排队项不会自动重发。";
        if(MessageBox.Show(Window.GetWindow(this),$"「{deskTitle}」\n\n{prompt}",
            pause?"全部暂停":"恢复派发",MessageBoxButton.OKCancel,MessageBoxImage.Warning,MessageBoxResult.Cancel)!=MessageBoxResult.OK) return;
        if(desk!=peer || busy || readOnly || pause==dispatchPaused || !Body.IsEnabled) {
            Status.Text="本桌状态有变，请重新核对派发状态。";
            return;
        }
        await Run(async()=>Render(await Request(new {op="round.dispatchPause",peer=desk,paused=pause,confirmed=true}),true));
    }
}
