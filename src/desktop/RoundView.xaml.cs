using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;

namespace YuanTable;

public partial class RoundView : UserControl
{
    internal record Engine(string Id,string Name,bool Ready)
    {
        public string Display=>Ready?Name:Name+" · 未接入";
        public override string ToString()=>Display;
    }
    internal record Session(string Key,string Id,string Harness,string Title,string? Cwd,
        string? Problem,double Time,string? Label,string? Engine,string? Route=null,string? ScopeStamp=null)
    {
        public string PickerTitle=>string.IsNullOrEmpty(Label)?Title:Label+" · "+Title;
        public string Detail=>$"{Engine}　{PickerTitle}\n{Cwd}\n{Id}\n{Problem}";
        public string Summary=>Problem==null?
            $"{Engine}  ·  {DateTimeOffset.FromUnixTimeMilliseconds((long)Time).LocalDateTime:MM-dd HH:mm}  ·  {Id[^6..]}":
            Engine+" · "+Problem;
        public Brush Color=>Problem==null?Brushes.LightSlateGray:Brushes.SandyBrown;
    }
    private record Post(string Author,string Text,long Time,string Speaker,string? RespondingTo,bool Withdrawn,int Number,int? Quote,string? Kind,
        bool Private,int[]? Quotes,int[]? Sources,int? ReplyTo,string[]? ChatIds=null,string? ChatDelivery=null,string? Mode=null,string? QueueId=null,
        string? BatchId=null,string? Channel=null,string? ShortPeer=null,string? CommandNotice=null,string? Coordination=null)
    {
        public Directive[] Commands {get; init;}=[];
        public CooperationWindow.Outcome[] Outcomes {get; init;}=[];
        public bool HasCommandNotice=>Private && Kind=="report" && !Withdrawn && !string.IsNullOrEmpty(CommandNotice);
        public Visibility CommandNoticeVisibility=>HasCommandNotice?Visibility.Visible:Visibility.Collapsed;
        public Visibility CanQuote=>Withdrawn || Private?Visibility.Collapsed:Visibility.Visible;
        public Visibility CanAnnounce=>Author=="user" && Kind=="decision" && !Private && !Withdrawn?Visibility.Visible:Visibility.Collapsed;
        public Visibility CanCorrect=>Author=="user" && !Private && !Withdrawn?Visibility.Visible:Visibility.Collapsed;
        public bool StartsTopic=>Mode=="topic" && Author=="user" && Kind=="question" && !Private && !Withdrawn;
        public Visibility TopicVisibility=>StartsTopic?Visibility.Visible:Visibility.Collapsed;
        public string TopicLabel=>StartsTopic?$"──　议题 #{Number}　"+Text.Split('\n',2)[0].Trim():"";
        public Visibility CanMember=>Withdrawn || Author is "user" or "external" || Private && Kind!="report"?Visibility.Collapsed:Visibility.Visible;
        public Visibility CanVisitMeeting=>!string.IsNullOrEmpty(ShortPeer) && (Kind=="meetingQuestion" ||
            Kind=="task" && Private)?Visibility.Visible:Visibility.Collapsed;
        public string MeetingLink=>Kind=="meetingQuestion"?"回原桌":"查看短会";
        public bool PlainText=>Private && Author=="user";
        // Only fold the long instruction that was already sent. Replies,
        // unresolved deliveries and the actual consent screen stay in full.
        public bool IsInstruction=>Private && !Withdrawn && (Coordination is "check" or "organize" ||
            Author=="user" && Kind is "plan" or "task" or "dispatch" or "return" && (Text.Length>140 || Text.Count(c=>c=='\n')>3));
        public string FirstLine=>Coordination switch {
            "check"=>"内部核验 · "+(Author=="user"?"请求":Text.TrimEnd().Split('\n').Last()),
            "organize"=>"负责人统筹 · "+(Author=="user"?"请求":Text.Split('\n')[0]),
            _=>IsInstruction?Text.Split('\n',2)[0].Trim():""};
        public string Heading=>$"#{Number}  "+(Withdrawn?"已放弃回执，不再转发":Private?
            (Kind switch {"task"=>"定向任务","plan"=>"协商分工","dispatch"=>"编号派发","return"=>"定向回传","help"=>"外部提议 · 未核实","report"=>Speaker+" · 定向答复",_=>"定向材料"}):
            Channel=="chat"?(Author=="user"?"你":Speaker)+"  ·  执行中聊天":
            Kind=="meetingQuestion"?Speaker+"  ·  短会提问":Kind=="meetingReply"?Speaker+"  ·  短会意见":
            Author=="user" ? (Kind=="interjection"?"你  ·  插话":Kind=="decision"?"你  ·  决定":"你"):
            Speaker+(Kind=="decisionReply"?$"  ·  回应决定 #{ReplyTo}":Kind=="closing"?"  ·  收尾":RespondingTo==null || RespondingTo=="用户"?"":"  ·  回应 "+RespondingTo))+
            (ChatDelivery==null?"":"　·　"+ChatDelivery)+
            (Private && Kind=="report" && ReplyTo!=null?"　·　对应 #"+ReplyTo:
            Private && Author=="user" && RespondingTo!=null?"　·　"+RespondingTo:
            Sources is { Length:>0 }?"  ·  来源 #"+string.Join("、#",Sources):
            Quotes is { Length:>0 }?"  ·  引用 #"+string.Join("、#",Quotes):Quote==null?"":"  ·  引用 #"+Quote);
        public string TimeLabel=>DateTimeOffset.FromUnixTimeMilliseconds(Time).LocalDateTime.ToString("MM-dd HH:mm");
        public Brush Color=>Author=="user"?Brushes.White:Brushes.Turquoise;
    }
    internal record Reminder(string Id,string Text);
    private record WaitItem(string Id,string Key,string Label,string Phase,string Kind,int Position,string[]? ChatIds=null,string? BatchId=null)
    {
        public bool IsTask=>Kind is "task" or "dispatch";
        public string Description=>string.IsNullOrWhiteSpace(Phase)?$"{Label} · 排队第 {Position} 位":Phase;
    }
    private record State(bool Online,string? Error,bool Active,string? Peer,string Phase,bool Pending,
                         string? Title,bool ReadOnly,Post[] Posts,Session[] Selected,Session[]? Items,string[]? Errors,string? Draft,Engine[]? Engines,
                         Budget? Budget,bool CanPause,bool Pausing,string? Mode,Reminder? Reminder,Execution[]? Executions,
                         RoundWorkPanel.EditRecord[]? EditRows,RoundWorkPanel.WorkStatus[]? Board,ApprovalPanel.Card[]? Approvals,
                         QuickPlan[]? Plans=null,WakeRow[]? Wakes=null,
                         ChatQueueInfo? ChatQueue=null,DiscussionCardState? Card=null,bool AnyActive=false,WaitItem[]? Waiting=null,
                         Directive[]? Directives=null,bool DispatchPaused=false,SideChat[]? SideChats=null,
                         CooperationWindow.SummaryInfo? Cooperation=null,CooperationWindow.Outcome[]? Outcomes=null);
    private WaitItem[] waiting=[];
    private readonly Dictionary<(string Peer,string Id),Action> queuedDrafts=new();
    private readonly List<Session> chosen=new();
    private readonly HashSet<string> changedRosters=new();
    private readonly DispatcherTimer timer=new(){Interval=TimeSpan.FromSeconds(2)};
    private readonly JsonSerializerOptions options=new(){PropertyNameCaseInsensitive=true};
    private Session[] items=[];
    private readonly Dictionary<string,(int[] Quotes,AgendaDraft Agenda)> drafts=new();
    private CoreClient? client;
    private bool busy,changing,dirty;
    private TaskCompletionSource? refreshingDesk;
    private bool arranging,toolsOpen,bridgeOnline;
    private string? peer,token,skip;
    private Reminder? reminder;
    private (string Peer,Reminder Item)? reminderReview;
    private bool pending,acceptQueue,readOnly;
    private bool preserveAgenda;
    private string? edit;
    private string deskTitle="",previousStatus="";
    internal bool Active {get;private set;}
    internal bool AnyActive {get;private set;}
    internal event Action<RecentTable[]>? TablesChanged;
    internal bool Busy=>busy;
    internal event Action? CaptionChanged;
    internal string Caption => peer==null ? "新建圆桌" : deskTitle+" · "+
        (mode switch { "chat"=>"闲聊","topic"=>"议题","execute"=>"执行",_=>"模式待核对" });

    public RoundView()
    {
        InitializeComponent();
        InitChannels();
        InitComposer();
        InitWritingArea();
        BulletinHost.Content=BuildBulletin();
        InitWorkDrafts();
        RoundLimit.ItemsSource=RoundMinuteChoices.Select(n=>n==0?"不限整轮":$"{n} 分钟").ToArray();
        RoundLimit.SelectedIndex=0;
        History.ItemsSource=new[]{"全部未读","最近 8 条未读","仅未读收尾","只发本轮","精简 · 重点原话","本次输入和引用"};
        History.SelectedIndex=0;
        History.SelectionChanged+=(_,_)=>Buttons();
        QuickReview.Checked+=(_,_)=>QuickButtons(!busy && client!=null);
        QuickReview.Unchecked+=(_,_)=>QuickButtons(!busy && client!=null);
        timer.Tick+=async(_,_)=>{
            Approvals.Tick();
            if (busy || client==null) return;
            try {
                var state=await Request(new {op="round.health"});
                ShowBridge(state);
            } catch(Exception e) { Status.Text=e.Message; }
        };
        Approvals.Closed+=Buttons;
        Approvals.Changed+=()=>{
            ReviewPending.Content=Approvals.Caption;
            ReviewPending.Visibility=Approvals.Caption==null?Visibility.Collapsed:Visibility.Visible;
        };
        Approvals.Decided+=ApprovalDecided;
        Back.Click+=(_,_)=>LeaveTableView();
        Body.SizeChanged+=(_,_)=>LayoutDesks();
        TotalLimit.TextChanged+=(_,_)=>{defaultLimits=false; Buttons();};
        SeatLimit.TextChanged+=(_,_)=>{defaultLimits=false; Buttons();};
        RoundLimit.SelectionChanged+=(_,_)=>{defaultLimits=false; Buttons();};
        Buttons();
    }
    internal void Connect(CoreClient connection)
    {
        client=connection;
        client.RoundChanged+=table=>Dispatcher.InvokeAsync(()=>{ if (connection==client) Changed(table); });
    }
    internal void Disconnect(string error)
    {
        ResetWritingArea();
        ClearBulletin();
        FlushWorkDrafts();
        timer.Stop();
        client=null;
        AnyActive=Active=false;
        SetWaiting([]);
        Approvals.Update(null,[]);
        SetExecutions([]);
        inspectingExecution=false;
        ResetChannels();
        QuickResetReview();
        reminder=null;
        reminderReview=null;
        preserveAgenda=false;
        token=skip=null;
        workPreview=false;
        Review.Visibility=Visibility.Collapsed;
        if(WorkOpen) CloseWork();
        Status.Text=error;
        Buttons();
    }
    private void Changed(string? table=null)
    {
        if(client==null) return;
        if(Visibility!=Visibility.Visible || peer==null || table!=null && table!=peer) {
            _=RefreshShelfAsync();
            return;
        }
        if (busy) {dirty=true;return;}
        _=Run(async()=>{
            var before=executions;
            var beforeWaiting=WorkPanel.WaitingSeats;
            Render(await Request(new {op="round.status",peer}),false);
            _=RefreshShelfAsync();
            if(WorkOpen && (!before.SequenceEqual(executions) || !beforeWaiting.SequenceEqual(WorkPanel.WaitingSeats))) {
                try { WorkPanel.RefreshExecutions(await ReadWorkAsync(),executions); }
                catch(Exception e) { WorkPanel.ShowError("执行记录刷新失败，请重开工作台。"+e.Message); }
            }
        });
    }
    private async Task Run(Func<Task> task)
    {
        if (busy || client==null) return;
        busy=true;
        var ready=refreshingDesk=new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Buttons();
        try { await task(); }
        catch(Exception e) {Status.Text=e.Message;}
        finally {
            busy=false;
            refreshingDesk=null;
            ready.TrySetResult();
            Buttons();
            if(dirty) {dirty=false;Changed();}
        }
    }
    private async Task<State> Request(object cmd)=>(await client!.SendAsync(cmd)).Deserialize<State>(options)!;

    internal void LeaveTableView() { SaveLocalState(); timer.Stop(); }

    internal Task LoadAsync(string? target=null,bool refresh=false)
    {
        timer.Start();
        return Run(async()=>{
            var keep=refresh && target==null?chosen.Select(s=>s.Key).ToArray():[];
            if(!refresh) {
                RememberDraft();
                ClearTable();
                DeskName.Clear();
                Search.Clear();
            }
            var data=await Request(new {op="round.list"});
            ShowBridge(data);
            items=data.Items!;
            IndexErrors.Text=string.Join("\n",data.Errors!);
            var filter=refresh?(EngineFilter.SelectedItem as Engine)?.Id:"";
            changing=true;
            try {
                EngineFilter.ItemsSource=new Engine[]{new("","全部引擎",true)}.Concat(data.Engines!).ToArray();
                EngineFilter.SelectedItem=EngineFilter.Items.Cast<Engine>().FirstOrDefault(x=>x.Id==filter);
                if(EngineFilter.SelectedIndex<0) EngineFilter.SelectedIndex=0;
            } finally { changing=false; }
            if(target!=null) {
                Display(await Request(new {op="round.open",peer=target}));
                return;
            }
            chosen.Clear();
            foreach(var key in keep) {
                var item=items.FirstOrDefault(s=>s.Key==key);
                if(item!=null) chosen.Add(item);
            }
            if(chosen.Count!=keep.Length) {
                chosen.Clear();
                IndexErrors.Text="有原会话已不可用，请重新选座。\n"+IndexErrors.Text;
            }
            Filter();
            ShowSelection();
        });
    }
    private async void NewClicked(object sender,RoutedEventArgs e)=>await LoadAsync();
    private async void RefreshClicked(object sender,RoutedEventArgs e)=>await LoadAsync(peer,true);
    private void EngineChanged(object sender,SelectionChangedEventArgs e)=>Filter();
    private void FilterChanged(object sender,TextChangedEventArgs e)=>Filter();
    private void Filter()
    {
        if(changing || !IsInitialized) return;
        Hint.Visibility=string.IsNullOrEmpty(Search.Text)?Visibility.Visible:Visibility.Collapsed;
        changing=true;
        try {
            var engine=EngineFilter.SelectedItem as Engine;
            string query=Search.Text.Trim();
            var visible=items.Where(s=>(string.IsNullOrEmpty(engine?.Id) || s.Harness==engine.Id)
                && s.Detail.Contains(query,StringComparison.OrdinalIgnoreCase)).OrderByDescending(s=>s.Label!=null).ToArray();
            Sessions.ItemsSource=visible;
            foreach(var session in visible)
                if(chosen.Contains(session)) Sessions.SelectedItems.Add(session);
            NoSessions.Text=engine?.Ready==false?engine.Name+" 尚未接入原会话圆桌":
                visible.Length==0?"没有匹配的原会话":"";
        } finally { changing=false; }
    }
    private void SeatChanged(object sender,SelectionChangedEventArgs e)
    {
        if(changing || busy || Active || peer!=null) return;
        foreach(Session s in e.RemovedItems) chosen.Remove(s);
        foreach(Session s in e.AddedItems) if(!chosen.Contains(s)) chosen.Add(s);
        ShowSelection();
    }
    private async void UpClicked(object sender,RoutedEventArgs e)=>await EditOrder(sender,-1);
    private async void DownClicked(object sender,RoutedEventArgs e)=>await EditOrder(sender,1);
    private async void RemoveClicked(object sender,RoutedEventArgs e)=>await EditOrder(sender,0);
    private void ClearClicked(object sender,RoutedEventArgs e)
    {
        chosen.Clear();
        Filter();
        ShowSelection();
    }
    private Task EditOrder(object sender,int delta)=>Run(async()=>{
        int i=chosen.FindIndex(s=>s.Key==(string)((Button)sender).Tag), j=i+delta;
        if(i<0 || j<0 || j>=chosen.Count) return;
        if(peer!=null) {
            var seats=chosen.Select(s=>s.Key).ToArray();
            (seats[i],seats[j])=(seats[j],seats[i]);
            Display(await Request(new {op="round.reorder",peer,seats}));
            return;
        }
        if(delta==0) {
            chosen.RemoveAt(i);
            Filter();
        } else (chosen[i],chosen[j])=(chosen[j],chosen[i]);
        ShowSelection();
    });
    private void MoreClicked(object sender,RoutedEventArgs e)
    {
        toolsOpen=!toolsOpen;
        Buttons();
    }
    private void ArrangeClicked(object sender,RoutedEventArgs e)
    {
        arranging=!arranging;
        ShowOrder();
    }
    private void AgendaClicked(object sender,RoutedEventArgs e)
    {
        bool expand=AgendaDetails.Visibility!=Visibility.Visible;
        AgendaDetails.Visibility=Shown(expand);
        AgendaToggle.Content=expand?"收起高级":"高级设置";
    }
    private void ShowOrder()
    {
        bool creating=peer==null;
        // The same controls move from the selection summary to the live roster.
        LayoutDesks();
        Grid.SetRow(SeatsFrame,creating?1:0);
        Grid.SetRowSpan(SeatsFrame,creating?1:3);
        SeatsFrame.Background=creating?Brushes.Transparent:PickerFrame.Background;
        PickerFrame.Visibility=ClearSeats.Visibility=Title.Visibility=Shown(creating);
        Scroll.Visibility=Shown(!creating);
        SeatHint.Visibility=Shown(creating && chosen.Count==0);
        ArrangeSeats.Content=arranging?"完成":"调序";
        OrderTitle.Text="本桌成员　"+chosen.Count+" 席";
        ClearSeats.IsEnabled=chosen.Count>0;
        Order.ItemsSource=chosen.Select((s,i)=>new {
            s.Key,s.Detail,s.Cwd,s.Color,s.Problem,Number=(i+1).ToString("00"),
            CanUp=i>0 && !readOnly,CanDown=i+1<chosen.Count && !readOnly,
            Remove=Shown(creating),Actions=Shown(!creating),Move=Shown(creating || arranging),
            Missing=Shown(s.Problem!=null),
            Identity=creating || arranging?s.Summary:"会话　"+s.Id[Math.Max(0,s.Id.Length-6)..],
            Label=((creating?localLabels.GetValueOrDefault(s.Key):null)??s.Label??s.Engine)+" · "+s.Title
        }).ToArray();
    }
    private void RememberDraft()
    {
        SaveDesk();
        RememberQuick();
        FlushWorkDrafts();
        if(peer!=null) drafts[peer]=(quotes.ToArray(),CaptureAgenda());
    }
    private void ClearTable()
    {
        ResetWritingArea();
        ClearBulletin();
        bulletinOpen=false;
        ExecutionTools.IsExpanded=false;
        currentPad=null;
        WorkNotice("");
        FindText.Clear();
        FindBar.Visibility=Visibility.Collapsed;
        PinnedTopic.Visibility=Visibility.Collapsed;
        localLabels.Clear();
        ResetComposer();
        activeDiscussionCard=null;
        manualDecision=false;
        arranging=toolsOpen=false;
        AgendaDetails.Visibility=Visibility.Collapsed;
        AgendaToggle.Content="高级设置";
        peer=token=skip=autoPreviewToken=extensionPreviewToken=null;
        SetCustomCount(false);
        Active=canPause=pausing=preserveAgenda=false;
        SetWaiting([]);
        QuickResetReview();
        ResetChannels();
        Approvals.Update(null,[]);
        SetExecutions([]);
        inspectingExecution=false;
        reminder=null;
        reminderReview=null;
        budget=null;
        quotes.Clear();
        mode="topic";
        UpdateQuote();
        pending=readOnly=false;
        chosen.Clear();
        items=[];
        Filter();
        Draft.Clear();
        Feed.ItemsSource=null;
        Empty.Visibility=Visibility.Visible;
        IndexErrors.Text="";
        edit="round.create";
        ShowSelection();
    }
    private void ShowSelection()
    {
        Title.Text=chosen.Count<2?(chosen.Count==0?"邀请成员":"再选一条会话"):"已选 "+chosen.Count+" 席";
        Sub.Text=chosen.Count<2?"从左边选人，在这里调整顺序。":
            "默认全桌参与，圆桌选择开场和接话成员。";
        Title.ToolTip=Sub.ToolTip=null;
        Empty.Visibility=Visibility.Collapsed;
        Status.Text="";
        NameLabel.Text="圆桌名称";
        SaveTable.Content="创建圆桌";
        ShowOrder();
        Buttons();
    }
    private void Display(State state)
    {
        RememberDraft();
        bool switched=peer!=state.Peer;
        if(switched) {
            arranging=toolsOpen=false;
            peer=state.Peer!;
            LoadDesk(peer,state.Mode);
            var saved=drafts.GetValueOrDefault(peer);
            quotes.Clear();
            if(saved.Quotes!=null) quotes.AddRange(saved.Quotes);
        }
        token=skip=edit=null;
        readOnly=state.ReadOnly;
        deskTitle=state.Title!;
        chosen.Clear();
        chosen.AddRange(state.Selected);
        ShowOrder();
        Title.Text=deskTitle;
        Title.ToolTip=deskTitle+"　·　"+peer![^8..];
        Sub.ToolTip=string.Join("\n\n",state.Selected.Select(s=>s.Detail));
        EmptyHeading.Text="这张桌还没有议题";
        EmptyNote.Text="直接写下问题，圆桌会安排谁先发言。";
        Render(state,true);
        var last=drafts.TryGetValue(peer!,out var draft)?draft.Agenda:deskPrefs.Agenda;
        if(last==null || !RestoreAgenda(last))
            ConfigureAgenda(state.Budget?.Paused!=null);
        if(switched) RestoreLocation();
    }
    private void NameClicked(object sender,RoutedEventArgs e)
    {
        toolsOpen=false;
        bool copy=sender==Copy;
        previousStatus=Status.Text;
        edit=copy?"round.copy":"round.rename";
        NameLabel.Text=copy?"新桌名称":"修改桌名";
        SaveTable.Content=copy?"确认复制":"保存";
        NameNote.Text=copy?
            $"仅复制 {chosen.Count} 个原会话、席位称呼和发言顺序。新桌不带历史、草稿、同步位置、授权或回执。共用的原会话仍记得以前的讨论。":
            "桌号、历史和回执都保留。下次发送起使用新桌名。";
        DeskName.Text=copy?(deskTitle.Length<=43?deskTitle+" · 副本":""):deskTitle;
        Buttons();
        DeskName.Focus();
        DeskName.SelectAll();
    }
    private void CancelNameClicked(object sender,RoutedEventArgs e)
    {
        edit=null;
        Status.Text=previousStatus;
        Buttons();
        FocusComposer();
    }
    private async void SaveClicked(object sender,RoutedEventArgs e)=>await Run(async()=>{
        string title=DeskName.Text.Trim();
        var state=edit=="round.create"
            ?await Request(new {op=edit,title,seats=chosen.Select(s=>s.Key).ToArray(),startChat=true,
                aliases=chosen.Where(s=>localLabels.ContainsKey(s.Key)).ToDictionary(s=>s.Key,s=>localLabels[s.Key])})
            :await Request(new {op=edit,peer,title});
        Display(state);
        FocusComposer();
    });
    private void ShowBridge(State state)
    {
        bridgeOnline=state.Online;
        Bridge.Text=state.Online?"●  反重力已连接":"○  反重力未连接";
        Bridge.ToolTip=state.Error ?? "仅选择反重力会话时需要 Sidecar。请在「本机接入」中查看或管理组件。";
        ShowTools();
    }
    private void ShowTools()
    {
        bool creating=peer==null;
        bool affected=!bridgeOnline && chosen.Any(s=>s.Harness=="agy");
        bool needsAccess=readOnly || affected;
        More.Content=toolsOpen?"收起  ∧":"更多  ∨";
        More.Visibility=Shown(!creating && edit==null);
        DeskTools.Visibility=Shown(creating || toolsOpen || needsAccess);
        TableActions.Visibility=NewTable.Visibility=HelpInbox.Visibility=Shown(!creating && toolsOpen);
        Observe.Visibility=DiscussionRequests.Visibility=Shown(!creating && toolsOpen && mode!="execute");
        CreateHint.Visibility=Shown(creating || needsAccess && !toolsOpen);
        var issue=chosen.FirstOrDefault(s=>s.Problem!=null);
        CreateHint.Text=creating?"至少选两条原会话，可跨引擎选择":
            !readOnly?"这张桌含反重力席位，发给它之前请检查连接":
            issue?.Problem=="未找到 Codex 可执行文件"?"未找到 codex.exe，请检查「本机接入」":
            issue?.Problem??"请核对席位后刷新会话";
        Bridge.Foreground=affected?Brushes.SandyBrown:(Brush)FindResource(bridgeOnline?"Mint":"Muted");
    }
    private void Render(State state,bool reset)
    {
        if(peer==null || state.Peer!=peer) return;
        ShowBridge(state);
        AnyActive=state.AnyActive || state.Active;
        // Keep the visible ordering. Only refresh the scope for the same full identity.
        if(state.Selected!=null) {
            var selected=state.Selected.ToDictionary(s=>s.Key);
            for(int i=0;i<chosen.Count;i++) {
                var seat=chosen[i];
                var current=selected.GetValueOrDefault(seat.Key);
                if(seat.Route!=current?.Route || seat.ScopeStamp!=current?.ScopeStamp)
                    chosen[i]=seat with {Route=current?.Route,ScopeStamp=current?.ScopeStamp};
            }
        }
        bool draw=reset || Active!=state.Active || pending!=state.Pending || mode!=(state.Mode??"topic") ||
            Feed.Items.Count!=state.Posts.Length || CommandsChanged(state) ||
            Active && !boardPosts.Select(p=>p.ShortPeer).SequenceEqual(state.Posts.Select(p=>p.ShortPeer));
        var outcome=CurrentOutcome(state);
        if(draw || latestOutcome?.Stamp!=outcome?.Stamp || latestOutcome?.State!=outcome?.State ||
           latestOutcome?.Info!=outcome?.Info || latestOutcome?.Busy!=outcome?.Busy ||
           latestOutcome?.ReadOnly!=outcome?.ReadOnly || latestOutcome?.OutsideExecution!=outcome?.OutsideExecution) {
            draw=true;
            latestOutcome=outcome;
            BoardOutcome.Content=outcome;
            BoardOutcome.Visibility=Shown(outcome!=null);
        }
        bool completed=Active && !state.Active;
        activeDiscussionCard=state.Card;
        manualDecision=state.Card==null && state.Phase.Contains("待拍板");
        mode=state.Mode??"topic";
        pending=state.Pending;
        Active=state.Active;
        RestoreWorkDrafts(state);
        bool queueChanged=!waiting.SequenceEqual(state.Waiting??[]) || !sideChats.SequenceEqual(state.SideChats??[]);
        RefreshChannels(state);
        if(queueChanged) SetWaiting(state.Waiting??[]);
        var next=mode=="execute"?state.Executions??[]:[];
        if(reset || queueChanged || !next.SequenceEqual(executions)) SetExecutions(next);
        RefreshQuick(state);
        RetirePlan.Visibility=Shown(state.ReadOnly && state.Cooperation!=null);
        RetirePlan.IsEnabled=!state.Active && !state.Pending;
        Approvals.Update(peer,readOnly || state.ReadOnly || !Active?[]:
            (state.Approvals??[]).Where(MatchesExecution).ToArray(),deskTitle);
        editRows=state.EditRows??[];
        int needsCheck=editRows.Count(row=>row.CanCheck);
        EditHistory.Content=needsCheck>0?$"待核对 {needsCheck}":"编辑权";
        EditHistory.Foreground=needsCheck>0?Brushes.SandyBrown:(Brush)FindResource("Ink");
        workBoard=state.Board??[];
        RefreshBoard(state);
        bool cycle=workBoard.Any(row=>row.Cycle);
        WorkProgress.Content=cycle?"循环等待":"工作公示";
        WorkProgress.Foreground=cycle?Brushes.SandyBrown:(Brush)FindResource("Ink");
        if(WorkOpen) {
            WorkPanel.RefreshEdits(editRows);
            WorkPanel.RefreshProgress(workBoard);
        }
        reminder=!Parallel && Active && !state.ReadOnly && mode=="execute" && state.Reminder is {Id.Length:>0,Text.Length:>0}
            ?state.Reminder:null;
        if(channelReview is { } change && !CanSendChannel(change)) {
            Confirm.Visibility=Visibility.Collapsed;
            ReviewTitle.Text="预览已失效";
            Details.Text="任务或接收范围已变化，未发送。请返回重新核对。";
        } else if(reminderReview is { } preview && (preview.Peer!=peer || preview.Item!=CurrentReminder(preview.Item.Id))) {
            Confirm.Visibility=Visibility.Collapsed;
            ReviewTitle.Text="收尾提醒已失效";
            Details.Text="执行状态已变化，未发送提醒。请返回查看最新状态。";
        } else if(inspectingExecution && !CanDismiss) {
            Confirm.Visibility=Visibility.Collapsed;
            ReviewTitle.Text="投递状态已变化";
            Details.Text="请返回查看最新状态，未放弃回执。";
        }
        budget=state.Budget;
        RenderComposer(state,reset || queueChanged);
        ReconcileWaiting(state);
        canPause=state.CanPause;
        pausing=state.Pausing;
        if(completed) {
            if(!pending && !preserveAgenda) ConfigureAgenda(budget?.Paused!=null,true);
            preserveAgenda=false;
        }
        UpdateBudget();
        if (draw || Active || queueChanged || edit==null)
            Status.Text=waiting.Any(w=>w.Phase==state.Phase)?"":state.Phase;
        RefreshBulletin(state);
        if(!draw) return;
        bool following=reset || Scroll.ScrollableHeight-Scroll.VerticalOffset<40;
        Feed.ItemsSource=WithCommands(state);
        UpdateTopic(state.Posts);
        if(reset) _=RefreshShelfAsync();
        UpdateQuote();
        Empty.Visibility=Shown(state.Posts.Length==0 && StagedPane.Visibility!=Visibility.Visible);
        if(following) Scroll.ScrollToEnd();
    }
    private void Buttons()
    {
        var enabled=client!=null && !busy;
        var canEdit=enabled && !Active;
        Approvals.IsEnabled=enabled;
        Review.IsEnabled=!Approvals.IsOpen;
        ReviewPending.IsEnabled=enabled && !Approvals.IsOpen;
        Toolbar.IsEnabled=Body.IsEnabled=Review.Visibility!=Visibility.Visible && !WorkOpen && !Approvals.IsOpen;
        WorkPanel.IsEnabled=enabled && Review.Visibility!=Visibility.Visible && !Approvals.IsOpen;
        Back.IsEnabled=!busy && Body.IsEnabled;
        bool naming=peer!=null && edit!=null;
        MembersButton.IsEnabled=canEdit && Body.IsEnabled && !naming && !pending;
        ModeButtons(canEdit,naming);
        NamePanel.Visibility=edit!=null?Visibility.Visible:Visibility.Collapsed;
        Composer.Visibility=edit==null?Visibility.Visible:Visibility.Collapsed;
        CancelName.Visibility=naming?Visibility.Visible:Visibility.Collapsed;
        PageTitle.Text=peer==null?"新建圆桌":deskTitle;
        PageTitle.ToolTip=peer==null?null:Title.ToolTip;
        CaptionChanged?.Invoke();
        ShowTools();
        TableActions.IsEnabled=canEdit && !readOnly && !naming && !Parallel;
        ResetOrder.Visibility=Agenda.Visibility=Shown(peer!=null && mode!="execute" && !naming);
        ArrangeSeats.Visibility=Shown(peer!=null && mode!="execute" && !readOnly && !naming);
        ArrangeSeats.IsEnabled=canEdit;
        Minutes.Visibility=Board.Visibility=Shown(peer!=null && !naming);
        Minutes.IsEnabled=canEdit && Body.IsEnabled && !naming && Feed.Items.Count>0;
        Observe.IsEnabled=canEdit && Body.IsEnabled && !naming;
        Order.Tag=Feed.Tag=Shown(mode!="execute");
        Agenda.IsEnabled=ResetOrder.IsEnabled=Order.IsEnabled=canEdit && !readOnly && !naming;
        bool restore=Continue.IsChecked==true && budget?.Paused is { Order.Length:>0 } paused && paused.Auto==Automatic;
        ResetOrder.Content=Automatic?(restore?"恢复名单":"全桌参与"):(restore?"恢复余下顺序":"全桌发言");
        PausedActions.Visibility=!Active && !pending && !readOnly && (Continue.IsChecked==true || mode=="execute") && budget?.Paused!=null?
            Visibility.Visible:Visibility.Collapsed;
        PausedActions.IsEnabled=canEdit;
        Pause.Visibility=Active && canPause?Visibility.Visible:Visibility.Collapsed;
        Pause.Content=pausing?"答完暂停":"我要插话";
        Pause.IsEnabled=enabled && !pausing;
        Pause.ToolTip="等这位答完，下一席之前暂停。未发出的插话留在输入框。";
        NewTable.IsEnabled=enabled && Body.IsEnabled && !naming;
        SaveTable.IsEnabled=canEdit && !readOnly && chosen.Count>=2 && chosen.All(s=>s.Problem==null) && !string.IsNullOrWhiteSpace(DeskName.Text);
        DeskName.IsReadOnly=busy;
        if(peer==null) NameNote.Text=chosen.Count<2?"至少选两条原会话，建桌不会调用模型。":
            chosen.Any(s=>s.Problem!=null)?"请移除不可用的会话，或刷新后重新选择。":
            string.IsNullOrWhiteSpace(DeskName.Text)?"给这张桌取个名字，以后从「消息」继续。":"建桌不会发消息。开聊前可调整成员与次数。";
        CancelName.IsEnabled=!busy;
        Draft.IsReadOnly=readOnly || busy && !Active || mode=="topic" && waiting.Length>0;
        DraftHint.Visibility=Shown(Draft.Text.Length==0 && mode!="execute" && !readOnly);
        DraftHint.Text=Active?"输入补充，等当前席答完后插话":mode=="chat"?"想聊什么？":"写下议题，或引用上方发言…";
        PickerFrame.IsEnabled=canEdit;
        Chooser.IsEnabled=enabled && (!Active || Parallel) && !naming;
        Refresh.IsEnabled=canEdit && Body.IsEnabled && !naming;
        UpdateAccess();
        Preview.IsEnabled=canEdit && !pending && !readOnly && !AutoScopeConflict && mode!="execute" && peer!=null && !string.IsNullOrWhiteSpace(Sequence.Text) &&
            (!string.IsNullOrWhiteSpace(Draft.Text) || Continue.IsChecked==true && budget?.Paused!=null);
        QueueList.IsEnabled=enabled;
        Stop.Visibility=Active && !Parallel && waiting.Length==0?Visibility.Visible:Visibility.Collapsed;
        Stop.IsEnabled=enabled;
        Remind.Visibility=reminder!=null?Visibility.Visible:Visibility.Collapsed;
        Remind.IsEnabled=enabled && reminder!=null && Body.IsEnabled;
        Inspect.Visibility=Recover.Visibility=!Parallel && !Active && pending?Visibility.Visible:Visibility.Collapsed;
        Inspect.IsEnabled=canEdit;
        Confirm.IsEnabled=enabled && !readOnly && (channelReview is { } change?
            CanSendChannel(change):reminderReview is { } preview?
            preview.Peer==peer && preview.Item==CurrentReminder(preview.Item.Id):
            inspectingExecution?CanDismiss:(!workPreview || !dispatchPaused) && (!Active || Parallel && workPreview));
        Recover.IsEnabled=canEdit && !readOnly;
        Tip.Text=readOnly?"只读回看":waiting.Length>0?"排队期间不占调用次数":Active?(pausing?"答完可预览插话":"当前席将继续回答"):pending?"":
            AutoScopeConflict?"只发本次输入和引用时，不能自动接话":"Ctrl + Enter 可先预览";
        AgainBar.Visibility=Shown(CanContinueAuto);
        AgainBar.IsEnabled=canEdit;
        if(AgainCount.Visibility!=Visibility.Visible)
            Again.Content=NaturalAgain?"继续讨论":"再聊 2 次";
        Tip.Visibility=Shown(AgainBar.Visibility!=Visibility.Visible);
        Preview.Visibility=Active || mode=="execute"?Visibility.Collapsed:Visibility.Visible;
        Preview.Content="预览";
        TopicSend.Content=Automatic?"自动接话":PauseEach.IsChecked==true?"发给下一席":Continue.IsChecked==true?"继续讨论":"发送";
        QuickButtons(enabled);
        ComposerButtons();
        UpdateDiscussionCard(enabled);
        TopicSend.Visibility=Shown(peer!=null && mode=="topic" && !Active && !pending && !readOnly &&
            activeDiscussionCard==null && AgainBar.Visibility!=Visibility.Visible);
        TopicSend.IsEnabled=Preview.IsEnabled;
        Announce.Visibility=Shown(peer!=null && mode!="execute" && !Active && !pending && !readOnly &&
            activeDiscussionCard==null && !naming && (!string.IsNullOrWhiteSpace(Draft.Text) || mode=="chat" && Unsent().Length>0));
        Announce.IsEnabled=canEdit && !dispatchPaused && (mode!="chat" || composerDraft.Editing==null);
        UpdateSendNotice();
        NavigationButtons(canEdit,naming);
        BoardButtons();
        ChannelButtons();
        UpdateStepStrip();
        UpdateAutoSettings();
        LayoutWritingArea();
        if(holdTimer.IsEnabled && heldScope!=HoldScope()) CancelHold();
    }
    private void TextChanged(object sender,TextChangedEventArgs e) { if(IsInitialized) Buttons(); }
    private void DraftKeyDown(object sender,KeyEventArgs e)
    {
        if(e.Handled || EditorComposing(Draft,e)) return;
        if(mode=="chat" && ChatKey(e)) return;
        if(e.Key!=Key.Enter || !(Keyboard.Modifiers==ModifierKeys.Control ||
            mode=="topic" && Keyboard.Modifiers==ModifierKeys.None)) return;
        e.Handled=true;
        if(e.IsRepeat) return;
        if(mode=="chat" && ChatHold.IsVisible && ChatHold.IsEnabled && !Active) {
            var batch=Unsent();
            if(batch.Length>0) _=Run(()=>NeedsMore?PreviewAgain(batch):PreviewDiscussion());
            return;
        }
        if(Preview.IsVisible && Preview.IsEnabled) PreviewClicked(Preview,e);
    }
    private void ReviewKeyDown(object sender,KeyEventArgs e)
    {
        if(e.Key!=Key.Escape || busy || MinuteSources.IsDropDownOpen || Approvals.IsOpen) return;
        e.Handled=true;
        CancelClicked(Review,e);
    }
    private async void PreviewClicked(object sender,RoutedEventArgs e)
    {
        if(mode=="chat" && Draft.Text.Length>0) { StageChat(); return; }
        await Run(()=>PreviewDiscussion());
    }
    private async void SendTopicClicked(object sender,RoutedEventArgs e)
    {
        if(mode!="topic" || !TopicSend.IsVisible || !TopicSend.IsEnabled || !Body.IsEnabled) return;
        await Run(()=>PreviewDiscussion(direct:true));
    }
    private async Task PreviewDiscussion(bool direct=false)
    {
        if(await PrepareInput(direct)) await CommitPreview();
    }
    // Resolve the exact on-screen selection without sending anything. A normal
    // submission can proceed only while its reviewed scope still matches.
    internal async Task<bool> PrepareInput(bool direct)
    {
        if(peer==null || Active || pending || readOnly || activeDiscussionCard!=null || mode=="execute" ||
           edit!=null || Review.Visibility==Visibility.Visible || WorkOpen || Approvals.IsOpen) return false;
        ChatPart[]? chat=mode=="chat" && Unsent() is {Length:>0} staged?staged:null;
        if(chat!=null && (Draft.Text.Length!=0 || composerDraft.Editing!=null || NeedsMore))
            throw new InvalidOperationException("请先完成编辑或核对续聊次数。");
        var order=OrderKeys();
        if(!int.TryParse(TotalLimit.Text,out int limit) || !int.TryParse(SeatLimit.Text,out int perSeat))
            throw new InvalidOperationException("请填写总次数和单席上限。");
        int? continueId=Continue.IsChecked==true?budget?.Id:null;
        int? roundMinutes=continueId==null?SelectedRoundMinutes:null;
        if(History.SelectedIndex<0) throw new InvalidOperationException("请选择历史补收范围。");
        if(AutoScopeConflict) throw new InvalidOperationException("只发本次输入和引用时，不能自动接话。");
        var history=HistoryModes[History.SelectedIndex];
        var data=await client!.SendAsync(new {op="round.preview",peer,text=chat==null?Draft.Text:null,chat,order,
            newChatRound=chat!=null && continueId==null,
            limit,perSeat,roundMinutes,continueId,history,quotes=quotes.ToArray(),strategy=Automatic?"auto":null,autoLead=Automatic,
            close=!Automatic && Closing.IsChecked==true,pauseEach=PauseEach.IsChecked==true});
        return PrepareDiscussion(data,null,direct);
    }
    private async void InspectClicked(object sender,RoutedEventArgs e)
    {
        if(MatchTarget(sender,Inspect,false,out var id)) await Run(()=>InspectAsync(id));
    }
    private async Task InspectAsync(string? messageId)
    {
        var data=await client!.SendAsync(DeliveryCommand("round.inspect",messageId));
        var receipt=data.GetProperty("id").GetString();
        if(messageId!=null && receipt!=messageId) throw new InvalidOperationException("投递目标已变化，请重新查看。");
        workPreview=false;
        token=null;
        skip=receipt;
        inspectingExecution=messageId!=null;
        ReviewTitle.Text="待核对投递　·　"+data.GetProperty("recipient").GetString();
        bool canSkip=data.GetProperty("dismissible").GetBoolean();
        string queue="";
        if(data.TryGetProperty("route",out var r) && r.GetString()=="queue") {
            var ack=data.TryGetProperty("queueId",out var q)?q.GetString():"未确认，仍有可能已经入队";
            var turn=data.TryGetProperty("turn",out var t)?t.GetString():"尚未确认";
            queue=$"入队编号　{ack}\n原生轮次　{turn}\n放弃回执不会撤销排队，原窗口仍可能稍后执行。请勿重复发送。\n\n";
        }
        Details.Text=queue+(readOnly?"只读回看。请先核对席位和本机接入，刷新会话后再核对回执。":
          canSkip?"先在原窗口核实。若放弃回执，这份材料不会再自动发送给该会话。":"请先在原窗口核对，再返回点击“核对回执”。")+
          "\n\n"+data.GetProperty("prompt").GetString();
        ShowReview("已人工核对，放弃回执",canSkip);
    }
    private void RemindClicked(object sender,RoutedEventArgs e)
    {
        if(!MatchTarget(sender,Remind,true,out var id) || peer==null || readOnly) return;
        var job=executions.FirstOrDefault(x=>x.Id==id);
        var current=job?.Reminder??reminder;
        if(current==null || id!=null && id!=current.Id) return;
        reminderReview=(peer,current);
        token=skip=null;
        workPreview=false;
        var seat=job?.Label??(Feed.Items.Cast<Post>().LastOrDefault()?.RespondingTo??"当前执行席");
        ReviewTitle.Text="核对收尾提醒　·　"+seat;
        Details.Text="仅向本次执行席提供以下提醒，不额外调用模型，也不改变授权范围。\n"+
            "引擎会在下一次工具完成后或推理前尝试递送。若本轮先结束，可能无法送达。\n\n"+current.Text;
        ShowReview("确认提醒收尾",true);
        Buttons();
    }
    private void ReviewFormatClicked(object sender,RoutedEventArgs e)
    {
        bool raw=Discussion.Visibility==Visibility.Visible;
        Discussion.Visibility=Shown(!raw);
        Details.Visibility=Shown(raw);
        ReviewFormat.Content=raw?"按席位查看":"查看原文";
        if(raw) { Details.ScrollToHome(); Details.Focus(); }
        else Discussion.Focus();
    }
    private void ShowReview(string action,bool enabled,bool minutes=false,bool discussion=false)
    {
        ClearMeetingReview();
        channelReview=null;
        if(!discussion) autoPreviewToken=announcementToken=null;
        ReviewFormat.Content="查看原文";
        ReviewFormat.Visibility=Discussion.Visibility=Shown(discussion);
        if(!discussion) Discussion.Clear();
        MinuteNav.Visibility=minutes && MinuteSources.Items.Count>0?Visibility.Visible:Visibility.Collapsed;
        if(!minutes) MinuteSources.ItemsSource=null;
        Confirm.Content=action;
        Confirm.Visibility=enabled?Visibility.Visible:Visibility.Collapsed;
        Review.Visibility=Visibility.Visible;
        // Keep permission and delivery previews as plain text.
        MinuteBody.Text=minutes?Details.Text:"";
        var colorMinutes=MinuteBody.Child as RichTextBox;
        MinuteFrame.Visibility=colorMinutes!=null?Visibility.Visible:Visibility.Collapsed;
        Details.Visibility=Shown(!discussion && colorMinutes==null);
        if(discussion) Discussion.Focus();
        else if(colorMinutes!=null) {
            colorMinutes.VerticalScrollBarVisibility=ScrollBarVisibility.Auto;
            colorMinutes.ScrollToHome();
            colorMinutes.Focus();
        } else {
            Details.ScrollToHome();
            Details.Focus();
        }
    }
    private void CancelClicked(object sender,RoutedEventArgs e)
    {
        ClearMeetingReview();
        Review.Visibility=Visibility.Collapsed;
        Discussion.Clear();
        bool returnToReminder=reminderReview!=null;
        channelReview=null;
        QuickResetReview();
        reminderReview=null;
        inspectingExecution=false;
        workPreview=false;
        token=skip=autoPreviewToken=extensionPreviewToken=announcementToken=null;
        Buttons();
        if(returnToReminder && Remind.IsEnabled) Remind.Focus();
        else if(!WorkOpen) FocusComposer();
    }
    private void FocusComposer()
    {
        if(mode=="execute") FocusChannel();
        else Draft.Focus();
    }
    private async void ConfirmClicked(object sender,RoutedEventArgs e)=>await Run(async()=>{
        if(Review.Visibility!=Visibility.Visible || Confirm.Visibility!=Visibility.Visible || readOnly) return;
        Review.Visibility=Visibility.Collapsed;
        Discussion.Clear();
        if(externalMeeting is { } meeting) {
            ClearMeetingReview();
            await SubmitExternalMeeting(meeting);
            return;
        }
        if(channelReview is { } change) {
            channelReview=null;
            await SendChannel(change);
            return;
        }
        if(reminderReview is { } preview) {
            reminderReview=null;
            if(preview.Peer!=peer || preview.Item!=CurrentReminder(preview.Item.Id))
                throw new InvalidOperationException("执行状态已变化，未发送提醒。");
            Render(await Request(new {op="round.remind",peer,messageId=preview.Item.Id,confirmed=true}),true);
            return;
        }
        if(skip!=null) {
            if(!CanDismiss) throw new InvalidOperationException("投递状态已变化，请重新核对。");
            var id=skip;
            inspectingExecution=false;
            skip=null;
            var state=await Request(new {op="round.dismiss",peer,@checked=id});
            Render(state,true);
            if(string.IsNullOrWhiteSpace(Draft.Text) && state.Draft!=null) Draft.Text=state.Draft;
        }
        else await CommitPreview();
    });
    private async Task CommitPreview()
    {
        var acceptWork=workPreview;
        bool extension=!acceptWork && token!=null && token==extensionPreviewToken;
        bool announcing=!acceptWork && token!=null && token==announcementToken;
        bool savedDecision=announcing && announcementSource>0;
        object command=announcing?new {op="round.send",peer,token,acceptQueue,acceptAnnouncement=true}:
            !acceptWork && token!=null && token==autoPreviewToken?
            new {op="round.send",peer,token,acceptQueue,acceptAuto=true,acceptExtension=extension}:
            acceptWork && token!=null && token==meetingToken?
            new {op="round.send",peer,token,acceptQueue,acceptWork,acceptNativeReview=nativeReviewPreview,acceptMeeting=true}:
            acceptWork && nativeReviewPreview?
            new {op="round.send",peer,token,acceptQueue,acceptWork,acceptNativeReview=true}:
            new {op="round.send",peer,token,acceptQueue,acceptWork};
        autoPreviewToken=announcementToken=null;
        ClearMeetingReview();
        workPreview=nativeReviewPreview=false;
        State state;
        try {state=await Request(command);}
        catch { QuickResetReview(); if(WorkOpen) CloseWork(); throw; }
        if(extension) SetCustomCount(false);
        // A changed session can fail its last check before creating a
        // ticket. Keep the unsent form in that case, including its scope.
        var queued=state.Waiting?.FirstOrDefault(w=>!waiting.Any(old=>old.Id==w.Id));
        bool addedInput=!savedDecision && queued==null && (acceptWork?
            state.Posts.Skip(Feed.Items.Count).Any(p=>p.Author=="user" && p.Private && p.QueueId==null):
            state.Posts.Length>Feed.Items.Count);
        bool keep=(acceptWork && budget?.Paused==null) ||
            (!addedInput && !state.Pending && (acceptWork || !string.IsNullOrWhiteSpace(Draft.Text)));
        preserveAgenda=state.Active && keep;
        if(addedInput && acceptWork) {
            if(IsQuickPreview) QuickSent(taskPreview?"task":"plan");
            else if(taskPreview && !cooperationTask) WorkPanel.ClearTaskDraft(peer!);
        }
        if(WorkOpen) CloseWork();
        if(queued!=null && peer!=null) {
            if(!acceptWork && !extension && !savedDecision) {
                // The topic or chat bubbles still belong to the user until the
                // matching input is actually present in this table's history.
                if(mode=="topic" && Draft.Text.Length>0) {
                    composerDraft.TopicQueueId=queued.Id;
                    draftDirty=true;
                }
                FlushComposer();
                var original=quotes.ToArray();
                queuedDrafts[(peer,queued.Id)]=()=>{
                    changedRosters.Remove(peer!);
                    if(quotes.SequenceEqual(original)) quotes.Clear();
                };
            } else if(IsQuickPreview && !reviewingPlan) queuedDrafts[(peer,queued.Id)]=KeepQuickDraft();
            else if(acceptWork && taskPreview && !cooperationTask) queuedDrafts[(peer,queued.Id)]=WorkPanel.KeepTaskDraft(peer);
            if(acceptWork && !cooperationTask && !reviewingPlan && (IsQuickPreview || taskPreview))
                TrackQueuedDraft(queued.Id,IsQuickPreview);
        }
        QuickResetReview();
        if(addedInput && !acceptWork) {
            if(peer!=null) changedRosters.Remove(peer);
            Draft.Clear();
            quotes.Clear();
        }
        Render(state,true);
        if(!state.Active && !state.Pending && !keep) ConfigureAgenda(state.Budget?.Paused!=null,true);
        if(acceptWork) FlushWorkDrafts();
    }
    private void SetWaiting(WaitItem[] rows)
    {
        waiting=rows;
        WorkPanel.WaitingSeats=rows.Where(w=>w.IsTask).Select(w=>w.Key).ToArray();
        QueueList.ItemsSource=rows;
        QueueStrip.Visibility=Shown(rows.Length!=0);
    }
    private void ReconcileWaiting(State state)
    {
        foreach(var key in queuedDrafts.Keys.Where(k=>k.Peer==peer).ToArray()) {
            if(waiting.Any(w=>w.Id==key.Id)) continue;
            if(queuedDrafts.Remove(key,out var clear) && state.Posts.Any(p=>p.Author=="user" && p.QueueId==key.Id))
                clear();
            ScheduleWorkDraft();
        }
    }
    private async void CancelWaiting(object sender,RoutedEventArgs e)
    {
        if(peer==null || !Body.IsEnabled || sender is not Button { IsEnabled:true, Tag:string id } ||
           !waiting.Any(w=>w.Id==id)) return;
        var table=peer;
        await Run(async()=>Render(await Request(new {op="round.stop",peer=table,messageId=id,waitingOnly=true}),true));
    }
    private async void StopClicked(object sender,RoutedEventArgs e)
    {
        if(MatchTarget(sender,Stop,true,out var messageId))
            await Run(async()=>Render(await Request(DeliveryCommand("round.stop",messageId)),true));
    }
    private async void RecoverClicked(object sender,RoutedEventArgs e)
    {
        if(!readOnly && MatchTarget(sender,Recover,false,out var messageId))
            await Run(async()=>Render(await Request(DeliveryCommand("round.recover",messageId)),true));
    }
}
