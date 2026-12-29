using Microsoft.Win32;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;

namespace YuanTable;

public partial class RoundWorkPanel : UserControl
{
    internal record Decision(int Number,string Text,int[] Sources,RoundView.CardQuestion[]? Questions=null);
    internal record Delivery(int Version,string Path,string Sha256,long Bytes,string Verification,string? DeliveredPath,string? Root=null);
    internal record Ticket(string Id,string From,string To,string Goal,string Scope,string Acceptance,
        string Status,int Used,int Limit,int? Source,string? Note,string? Feedback,Delivery[] Versions);
    internal record Report(int Number,string Key,string Goal,string Scope,string Acceptance,string? Reply,
        bool Pending,string? RequestId,string? Note=null,string? CommandNotice=null);
    internal record Snapshot(string Mode,Decision[] Decisions,Ticket[] Requests,Report[] Reports);
    internal record WorkStatus(int Number,string Label,string State,string Activity,string Output,string[] Files,
        string[] GitFiles,string[] Commits,string[] Waiting,string[] Incoming,string[] Delivered,bool Cycle)
    {
        public bool Matches(WorkStatus other)=>Number==other.Number && Label==other.Label && State==other.State &&
            Activity==other.Activity && Output==other.Output && Cycle==other.Cycle &&
            Files.SequenceEqual(other.Files) && GitFiles.SequenceEqual(other.GitFiles) && Commits.SequenceEqual(other.Commits) &&
            Waiting.SequenceEqual(other.Waiting) && Incoming.SequenceEqual(other.Incoming) && Delivered.SequenceEqual(other.Delivered);
    }
    internal record EditRecord(string Id,string Label,string[] Files,string Mode,string Phase,bool CanCheck,string[] Commits,
        string? Root=null,int? InputNumber=null,string[]? GitFiles=null)
    {
        public string Policy=>Mode switch {"strict"=>"严格","normal"=>"常规",_=>"未知"};
        public string Owner=>InputNumber>0?$"#{InputNumber}　{Label}":Label;
        public bool Matches(EditRecord other)=>Id==other.Id && Label==other.Label && Mode==other.Mode &&
            Root==other.Root && InputNumber==other.InputNumber &&
            Phase==other.Phase && CanCheck==other.CanCheck && Files.SequenceEqual(other.Files) && Commits.SequenceEqual(other.Commits) &&
            (GitFiles??[]).SequenceEqual(other.GitFiles??[]);
    }
    internal record Callbacks(Action Close,Action<int> Jump,Action<object,string?,string?,bool> Preview,
        Action<object,string?> Save,Action Switch,Action<Decision>? PrepareDecision=null);
    internal record Source(int Number,string Author,string Speaker,string Text)
    {
        public string Label=>$"#{Number}　{Speaker}　{Line(Text)}";
    }
    private record Seat(string Key,string Name)
    {
        public override string ToString()=>Name;
    }
    private record Entry(string Id,string Heading,string Caption,string Detail,object Data);
    private record Draft(string? From,string? To,string Goal,string Scope,string Acceptance,string Limit,int[] Sources,
        int Policy,string Repo);
    private record Row(string Label,string Text,int? Number=null,bool PlainText=true)
    {
        public Visibility Link=>Show(Number!=null);
    }
    private static string Line(string text)=>text.Replace('\n',' ').Replace('\r',' ');
    private static Visibility Show(bool visible)=>visible?Visibility.Visible:Visibility.Collapsed;
    private string peer="",tab="";
    private bool loading,viewOnly,drafting;
    private RoundView.Execution[] executions=[];
    private EditRecord[] edits=[];
    private WorkStatus[] progress=[];
    internal string[] WaitingSeats {get;set;}=[];
    private bool Parallel=>executions.Length!=0 || WaitingSeats.Length!=0;
    private bool Locked=>viewOnly || Progress || Board && Parallel;
    private sealed record Occupant(string Label,string Status);
    private Occupant? Occupied(string? key)=>executions.FirstOrDefault(x=>x.Key==key) is { } job
        ?new(job.Label,job.Status):key!=null && WaitingSeats.Contains(key)?new(Person(key),"排队中"):null;
    private readonly Dictionary<(string Peer,string Tab),Draft> drafts=new();
    private readonly Dictionary<(string Peer,string Id,string To,int Used),(int Policy,string Repo)> dispatchDrafts=new();
    private record TicketKey(string Peer,string Id,string From,string To,int Used,string Status,Delivery? Version);
    private readonly Dictionary<TicketKey,(string Feedback,string Destination)> ticketDrafts=new();
    private TicketKey KeyOf(Ticket t)=>new(peer,t.Id,t.From,t.To,t.Used,t.Status,t.Versions.LastOrDefault());
    private Snapshot data=null!;
    private Callbacks actions=null!;
    private Source[] sources=[];
    private RoundView.Session[] seats=[];
    private Ticket? ticket;
    private Action? confirmed;
    private bool New=>Entries.SelectedItem==null;
    private bool Board=>tab=="board";
    private bool Request=>tab=="requests";
    private bool Edits=>tab=="edits";
    private bool Progress=>tab=="progress";
    private EditRecord? SelectedEdit=>(Entries.SelectedItem as Entry)?.Data as EditRecord;
    private string? EditMode=>EditPolicy.SelectedIndex switch {1=>"normal",2=>"strict",_=>null};

    public RoundWorkPanel() => InitializeComponent();

    internal void RememberDraft()
    {
        CaptureForm();
        drafting=false;
    }
    private void CaptureForm()
    {
        if(ticket is { } current && !viewOnly) {
            var key=KeyOf(current);
            if(Feedback.Text.Length+Destination.Text.Length>0) ticketDrafts[key]=(Feedback.Text,Destination.Text);
            else ticketDrafts.Remove(key);
        }
        if(ticket is {Status:"open"} req && !viewOnly) {
            var key=(peer,req.Id,req.To,req.Used);
            if(EditMode!=null) dispatchDrafts[key]=(EditPolicy.SelectedIndex,TargetRepo.Text);
            else dispatchDrafts.Remove(key);
        }
        if(!drafting) return;
        var selected=SourceSection.Visibility==Visibility.Visible?
            SelectedSources().Select(p=>p.Number).ToArray():Array.Empty<int>();
        var draft=new Draft((FromSeat.SelectedItem as Seat)?.Key,(ToSeat.SelectedItem as Seat)?.Key,
            Goal.Text,Scope.Text,Acceptance.Text,Limit.Text,selected,EditPolicy.SelectedIndex,TargetRepo.Text);
        if(selected.Length>0 || draft.Goal.Length+draft.Scope.Length+draft.Acceptance.Length+draft.Repo.Length>0)
            drafts[(peer,tab)]=draft;
        else drafts.Remove((peer,tab));
    }
    internal bool HasMemberDraftFor(string table)=>drafts.Keys.Any(k=>k.Peer==table);
    internal Action KeepTaskDraft(string table)
    {
        var key=(table,"task");
        var saved=drafts.GetValueOrDefault(key);
        return ()=>{
            if(!ReferenceEquals(saved,drafts.GetValueOrDefault(key))) return;
            if(peer==table && tab=="task" && drafting) return;
            ClearTaskDraft(table);
        };
    }
    internal void ClearTaskDraft(string table)
    {
        drafts.Remove((table,"task"));
        if(peer==table && tab=="task") drafting=false;
    }
    internal void ShowTable(string table,string title,string section,Snapshot snapshot,RoundView.Session[] members,
        Source[] posts,bool viewOnly,Callbacks callbacks,RoundView.Execution[] running,EditRecord[] records,WorkStatus[]? board=null,string? select=null)
    {
        RememberDraft();
        Sources.ItemsSource=null;
        peer=table;
        seats=members;
        sources=posts;
        this.viewOnly=viewOnly;
        executions=running;
        edits=records;
        progress=board??[];
        ticket=null;
        actions=callbacks;
        TableName.Text=title;
        TableName.ToolTip=title;
        loading=true;
        tab=section;
        (Board?BoardTab:Request?RequestTab:Edits?EditTab:Progress?ProgressTab:TaskTab).IsChecked=true;
        loading=false;
        HideConfirmation();
        LoadChanges(snapshot,select);
    }

    private string Person(string key)=>key=="user"?"你":seats.FirstOrDefault(x=>x.Key==key)?.Label??"缺席成员";
    private string DirectoryOf(string key)=>seats.FirstOrDefault(x=>x.Key==key)?.Cwd??"工作区不可用";
    private static string Stage(string status)=>status switch {
        "open"=>"待派发", "submitted"=>"已提交", "delivered"=>"已送达", "accepted"=>"已验收",
        "blocked"=>"受阻", "clarify"=>"待澄清", "declined"=>"已拒绝", "cancelled"=>"已取消",
        _=>"状态待核对"
    };
    private RoundView.Execution? PendingReport(Report r)=>executions.FirstOrDefault(x=>x.InputNumber==r.Number && x.Key==r.Key);
    private string Result(Report r)=>PendingReport(r)?.Status??(r.Pending?"待核对":string.IsNullOrEmpty(r.Reply)?"无确认答复":
        string.IsNullOrEmpty(r.CommandNotice)?"已回复":"已回复 · 命令提示");
    private string TicketStage(Ticket r)
    {
        if(executions.FirstOrDefault(x=>x.RequestId==r.Id) is { } job) return job.Status;
        if(r.Status=="submitted" && r.Versions.LastOrDefault() is { } version) {
            if(r.From=="user") return "待验收";
            if(string.IsNullOrEmpty(version.DeliveredPath)) return "待复制";
            return r.Used<r.Limit?"待回传":"回传次数已用完";
        }
        return r.Status=="delivered"?"已送达 · 待验收":Stage(r.Status);
    }
    private IEnumerable<Entry> ListEntries()
    {
        if(Progress) return progress.OrderByDescending(s=>s.Cycle).ThenByDescending(s=>s.Number>0).Select(s=>s.Number==0
            ?new Entry("idle:"+s.Label,s.Label,s.State,"本桌尚未派发任务",s)
            :new Entry(s.Number.ToString(),$"#{s.Number}　{s.State}　·　{s.Label}",
                s.Cycle?"循环等待":string.IsNullOrWhiteSpace(s.Activity)?"未填报工作内容":Line(s.Activity),
                $"等待 {s.Waiting.Length}　待回应 {s.Incoming.Length}　交付 {s.Delivered.Length}",s));
        if(Edits) return edits.OrderByDescending(e=>e.CanCheck).Select(e=>new Entry(e.Id,
            $"{e.Owner}　·　{(e.CanCheck?"待核对":e.Policy)}",Line(e.Phase),
            $"{e.Files.Length} 个文件　{e.Commits.Length} 笔提交",e));
        if(Board) return data.Decisions.Reverse().Select(d=>new Entry(d.Number.ToString(),
            $"#{d.Number}　用户决定",Line(d.Text),$"引用 {d.Sources.Length} 条原话",d));
        if(Request) return data.Requests.Reverse().Select(r=>new Entry(r.Id,$"{r.Id}　{TicketStage(r)}",
            Line(r.Goal),$"{Person(r.From)} → {Person(r.To)}",r));
        return data.Reports.Reverse().Select(r=>new Entry(r.Number.ToString(),$"#{r.Number}　{Result(r)}",
            Line(r.Goal),$"{Person(r.Key)}　{r.RequestId}",r));
    }
    private void LoadChanges(Snapshot snapshot,string? select)
    {
        data=snapshot;
        var entries=ListEntries().ToArray();
        loading=true;
        NewItem.Visibility=Show(!Edits && !Progress);
        NewItem.Content=Board?"＋ 记录决定":Request?"＋ 登记请求":"＋ 新任务";
        NewItem.IsEnabled=!Locked;
        Entries.ItemsSource=entries;
        var restore=!Locked && select==null && drafts.ContainsKey((peer,tab));
        Entries.SelectedItem=restore?null:(entries.FirstOrDefault(x=>x.Id==select)??entries.FirstOrDefault());
        if(Entries.SelectedItem!=null) Entries.ScrollIntoView(Entries.SelectedItem);
        EmptyList.Visibility=Show(entries.Length==0);
        loading=false;
        Display(Progress && select!=null && (Entries.SelectedItem as Entry)?.Id==select);
    }
    internal void RefreshProgress(WorkStatus[] rows)
    {
        if(progress.Length==rows.Length && progress.Zip(rows).All(pair=>pair.First.Matches(pair.Second))) return;
        progress=rows;
        if(Progress) LoadChanges(data,(Entries.SelectedItem as Entry)?.Id);
    }
    internal void RefreshEdits(EditRecord[] rows)
    {
        if(edits.Length==rows.Length && edits.Zip(rows).All(pair=>pair.First.Matches(pair.Second))) return;
        edits=rows;
        if(!Edits) return;
        var selected=SelectedEdit;
        bool stale=confirmed!=null && (selected==null || !edits.Any(selected.Matches));
        if(stale) HideConfirmation();
        LoadChanges(data,selected?.Id);
        if(stale) ShowError("编辑权状态已变化，请重新核对。");
    }
    internal void RefreshExecutions(Snapshot snapshot,RoundView.Execution[] running)
    {
        executions=running;
        if(Progress) {
            data=snapshot;
            SetMode(snapshot.Mode);
            return;
        }
        if(!drafting) {
            RememberDraft();
            LoadChanges(snapshot,(Entries.SelectedItem as Entry)?.Id);
            return;
        }
        // A different seat may report back while the user edits an assignment.
        // Update the list and seat availability without resetting any fields.
        data=snapshot;
        loading=true;
        try {
            Entries.ItemsSource=ListEntries().ToArray();
            Entries.SelectedItem=null;
            EmptyList.Visibility=Show(Entries.Items.Count==0);
            ResetAssignees();
        } finally { loading=false; }
        Buttons();
    }
    internal void SetMode(string mode)
    {
        data=data with {Mode=mode};
        WorkMode.Text=mode switch {"execute"=>"执行模式","chat"=>"闲聊模式","topic"=>"议题模式",_=>"模式待核对"};
        Buttons();
    }
    private void TabChanged(object sender,RoutedEventArgs e)
    {
        if(loading || !IsInitialized) return;
        RememberDraft();
        tab=(string)((RadioButton)sender).Tag;
        LoadChanges(data,null);
    }
    private void NewClicked(object sender,RoutedEventArgs e)
    {
        NativeReview.IsChecked=false;
        if(Entries.SelectedItem!=null) Entries.SelectedItem=null;
        Goal.Focus();
        Sheet.ScrollToTop();
    }
    private void EntryChanged(object sender,SelectionChangedEventArgs e)
    {
        if(loading) return;
        RememberDraft();
        Display();
    }
    private void Display(bool keepScroll=false)
    {
        var entry=Entries.SelectedItem as Entry;
        var prior=ticket;
        ticket=entry?.Data as Ticket;
        if(ticket==null || prior?.Status!="open" || ticket.Status!="open" ||
           ticket.Id!=prior.Id || ticket.To!=prior.To || ticket.Used!=prior.Used) {
            NativeReview.IsChecked=false;
            EditPolicy.SelectedIndex=0;
            TargetRepo.Clear();
            if(!Locked && ticket is {Status:"open"} req &&
                dispatchDrafts.TryGetValue((peer,req.Id,req.To,req.Used),out var saved)) {
                EditPolicy.SelectedIndex=saved.Policy;
                TargetRepo.Text=saved.Repo;
            }
        }
        Rows.ItemsSource=null;
        ShowHistory(false);
        if(ticket!=null && !viewOnly && ticketDrafts.TryGetValue(KeyOf(ticket),out var draft)) {
            Feedback.Text=draft.Feedback;
            Destination.Text=draft.Destination;
        } else {
            Feedback.Clear();
            Destination.Clear();
        }
        if(!keepScroll) Sheet.ScrollToTop();
        Form.Visibility=Show(!Edits && New && !Locked);
        CycleWarning.Visibility=Show(entry?.Data is WorkStatus {Cycle:true});
        if(Progress && entry==null) {
            Heading.Text="还没有工作公示";
            Subheading.Text="派发任务后，可在这里查看各席当前或最近一项任务。";
        } else if(Edits && entry==null) {
            Heading.Text="还没有编辑权记录";
            Subheading.Text="在任务或编号派发时选择协作编辑。成员申请后，这里会显示占用的文件和核实的提交。";
        } else if(entry==null) {
            Heading.Text=Locked?"暂无记录":Board?"记录决定":Request?"登记协作请求":"新建任务";
            Subheading.Text=Locked?"仅读取本桌记录。":Board?"选出依据，再写下你的决定。":
                Request?"登记后生成编号。派发和验收由你分别确认。":"先选执行席，再说明要做什么、可以改哪里、如何验收。";
            if(!Locked) {
                ResetForm();
                drafting=true;
            }
        } else {
            Heading.Text=entry.Heading;
            Subheading.Text=entry.Detail;
            Rows.ItemsSource=Detail(entry.Data).ToArray();
        }
        SetMode(data.Mode);
    }
    private void ResetForm()
    {
        SeatReset.Visibility=Visibility.Collapsed;
        Assignees.Visibility=Workspace.Visibility=WorkFields.Visibility=Show(!Board);
        FromSection.Visibility=LimitRow.Visibility=Show(Request);
        Grid.SetColumn(ToSection,Request?1:0);
        Grid.SetColumnSpan(ToSection,Request?1:2);
        GoalLabel.Text=Board?"我的决定":"目标";
        ScopeLabel.Text=Request?"执行范围与允许共享的内容":"允许的操作与工作区范围";
        Goal.MaxLength=Request?800:1200;
        Scope.MaxLength=Request?800:1000;
        var draft=drafts.GetValueOrDefault((peer,tab));
        Goal.Text=draft?.Goal??"";
        Scope.Text=draft?.Scope??"";
        Acceptance.Text=draft?.Acceptance??"";
        Limit.Text=draft?.Limit??"6";
        loading=true;
        FromSeat.ItemsSource=new[]{new Seat("user","我自己")}.Concat(SeatList()).ToArray();
        FromSeat.SelectedItem=FromSeat.Items.Cast<Seat>().FirstOrDefault(s=>s.Key==(draft?.From??"user"));
        ToSeat.SelectedItem=null;
        loading=false;
        ResetMembers();
        if(draft==null) return;
        ToSeat.SelectedItem=ToSeat.Items.Cast<Seat>().FirstOrDefault(s=>s.Key==draft.To);
        if(tab=="task" && ToSeat.SelectedItem is Seat recipient && recipient.Key==draft.To) {
            EditPolicy.SelectedIndex=draft.Policy;
            TargetRepo.Text=draft.Repo;
        }
        var selected=Sources.Items.Cast<Source>().Where(p=>draft.Sources.Contains(p.Number));
        if(Board) foreach(var post in selected) Sources.SelectedItems.Add(post);
        else Sources.SelectedItem=selected.FirstOrDefault();
    }
    private IEnumerable<Seat> SeatList(bool availability=false)=>seats.Select((s,i)=>new Seat(s.Key,$"{i+1:00} · {s.Label}"+
        (availability && Occupied(s.Key) is { } job?" · "+job.Status:"")));
    private void FromChanged(object sender,SelectionChangedEventArgs e)
    {
        if(!loading && IsInitialized) ResetMembers();
    }
    private void ResetAssignees()
    {
        var from=(FromSeat.SelectedItem as Seat)?.Key??"user";
        var to=(ToSeat.SelectedItem as Seat)?.Key;
        var list=SeatList(true).Where(s=>s.Key!=from).ToArray();
        ToSeat.ItemsSource=list;
        ToSeat.SelectedItem=list.FirstOrDefault(s=>s.Key==to)??list.FirstOrDefault(s=>Occupied(s.Key)==null)??list.FirstOrDefault();
    }
    private void ResetMembers()
    {
        var from=(FromSeat.SelectedItem as Seat)?.Key??"user";
        ResetAssignees();
        SourceSection.Visibility=Show(Board || Request && from!="user");
        SourceLabel.Text=Board?"出处　选 1 至 8 条本桌公开发言":"请求依据　选一条请求方的公开发言";
        Sources.UnselectAll();
        Sources.SelectionMode=Board?SelectionMode.Multiple:SelectionMode.Single;
        Sources.ItemsSource=Board?sources:sources.Where(p=>p.Author==from).ToArray();
        ShowSources();
    }
    private void ToChanged(object sender,SelectionChangedEventArgs e)
    {
        var seat=seats.FirstOrDefault(x=>x.Key==(ToSeat.SelectedItem as Seat)?.Key);
        Workspace.Text=seat==null?"":$"{seat.Title}　·　会话目录　{seat.Cwd}";
        if(!loading && IsInitialized && drafting) {
            if(!Request && !Board && (NativeReview.IsChecked==true || TargetRepo.Text.Length>0))
                SeatReset.Visibility=Visibility.Visible;
            NativeReview.IsChecked=false;
            TargetRepo.Clear();
            Buttons();
        }
    }
    private Source[] SelectedSources()=>Sources.SelectedItems.Cast<Source>().OrderBy(p=>p.Number).ToArray();
    private void SourceChanged(object sender,SelectionChangedEventArgs e)=>ShowSources();
    private void ShowSources()
    {
        var selected=SelectedSources();
        Picked.Text=Sources.Items.Count==0?"暂无符合条件的公开发言":
            selected.Length==0?"请选择原话":"已选　"+string.Join("、",selected.Select(p=>"#"+p.Number));
        Excerpt.Text=string.Join("\n\n",selected.Select(p=>$"#{p.Number}　{p.Speaker}\n{p.Text}"));
        Excerpt.Visibility=Show(selected.Length>0);
    }
    private Row Origin(int n)
    {
        var post=sources.FirstOrDefault(p=>p.Number==n);
        return post==null?new($"出处 #{n}","原话不可用"):new($"出处 #{n}　{post.Speaker}",post.Text,n);
    }
    private static Row DeliveryRow(Delivery v,string title)
    {
        var delivered=string.IsNullOrEmpty(v.DeliveredPath)?"":$"\n请求方路径　{v.DeliveredPath}";
        var root=string.IsNullOrWhiteSpace(v.Root)?"":$"交付来源　{v.Root}\n";
        return new($"{title} v{v.Version}　·　{v.Bytes:N0} 字节",
            $"{root}执行方路径　{v.Path}{delivered}\nSHA-256　{v.Sha256}\n验证　{v.Verification}");
    }
    private void ShowHistory(bool expanded)
    {
        HistoryRows.ItemsSource=null;
        HistoryToggle.Visibility=Show(ticket is {Versions.Length:>1});
        if(ticket is not {Versions.Length:>1} req) return;
        HistoryToggle.Content=expanded?"收起历史版本":$"查看历史版本（{req.Versions.Length-1}）";
        if(expanded) HistoryRows.ItemsSource=req.Versions.Reverse().Skip(1).Select(v=>DeliveryRow(v,"历史交付")).ToArray();
    }
    private void HistoryClicked(object sender,RoutedEventArgs e)=>ShowHistory(HistoryRows.ItemsSource==null);
    private IEnumerable<Row> Detail(object item)
    {
        if(item is WorkStatus status) {
            if(status.Number==0) yield break;
            yield return new("工作内容　·　成员自报",string.IsNullOrWhiteSpace(status.Activity)?"未填报":status.Activity);
            yield return new("预计产出　·　成员自报",string.IsNullOrWhiteSpace(status.Output)?"未填报":status.Output);
            if(status.Waiting.Length>0) yield return new("正在等待",string.Join("\n",status.Waiting));
            if(status.Incoming.Length>0) yield return new("其他席位的请求",string.Join("\n",status.Incoming));
            if(status.Delivered.Length>0) yield return new("交付记录",string.Join("\n",status.Delivered));
            if(status.Files.Length>0) yield return new("文件编辑权（rw）",string.Join("\n",status.Files));
            if(status.GitFiles.Length>0) yield return new("Git 提交权",string.Join("\n",status.GitFiles));
            if(status.Commits.Length>0) yield return new("已核实的提交",string.Join("\n",status.Commits));
        } else if(item is EditRecord edit) {
            yield return new("状态",edit.Phase);
            yield return new("申请编号　·　"+edit.Policy+"协作编辑",edit.Id);
            if(!string.IsNullOrEmpty(edit.Root)) yield return new("目标仓库",edit.Root);
            yield return new("本组文件　·　编辑权（rw）",string.Join("\n",edit.Files));
            if(edit.GitFiles is {Length:>0}) yield return new("当前 Git 提交权",string.Join("\n",edit.GitFiles));
            if(edit.Commits.Length>0) yield return new("已核实的提交",string.Join("\n",edit.Commits));
        } else if(item is Decision d) {
            yield return new("决定",d.Text,d.Number);
            foreach(var q in d.Questions??[]) if(q.Options.Length>0)
                yield return new("当时的选项　·　"+q.Title,string.Join("\n",q.Options.Select((o,i)=>
                    $"{(char)('A'+i)}　{o.Text}"+(o.Recommended?"　·　成员推荐":""))));
            foreach(var number in d.Sources) yield return Origin(number);
        } else if(item is Report r) {
            yield return new("执行目标",r.Goal,r.Number);
            if(!string.IsNullOrEmpty(r.CommandNotice)) yield return new("命令提示",r.CommandNotice);
            yield return new("执行席回报",r.Reply??PendingReport(r)?.Phase??(r.Pending?"回到圆桌核对回执。":"暂未取得确认答复。"),
                PlainText:r.Reply==null);
            if(!string.IsNullOrWhiteSpace(r.Note)) yield return new("执行记录",r.Note);
            yield return new("允许的操作与范围",r.Scope);
            yield return new("验收条件",r.Acceptance);
        } else if(item is Ticket req) {
            yield return new($"目标　·　已用 {req.Used}/{req.Limit} 次",req.Goal);
            yield return new("操作和共享范围",req.Scope);
            yield return new("验收条件",req.Acceptance);
            if(!string.IsNullOrWhiteSpace(req.Feedback)) yield return new("返修意见",req.Feedback);
            if(!string.IsNullOrWhiteSpace(req.Note)) yield return new("执行说明",req.Note);
            if(req.Versions.LastOrDefault() is { } v) yield return DeliveryRow(v,"最近交付");
            if(req.Source is int n) yield return Origin(n);
        }
    }

    private void EditPolicyChanged(object sender,SelectionChangedEventArgs e)
    {
        if(!IsInitialized) return;
        if(EditMode==null) TargetRepo.Clear();
        DescribePolicy();
    }
    private void DescribePolicy()
    {
        RepoSection.Visibility=Show(EditMode!=null);
        RepoOrigin.Visibility=Show(ticket!=null);
        if(ticket!=null) RepoOrigin.Text="会话目录　"+DirectoryOf(ticket.To);
        EditHint.Text=EditMode==null?"同仓并行写入时，从第一项任务起为各席选择相同策略。":
            "请先安装并信任写前钩子。等上一席显示「写前检查已响应」，再按相同策略派发。\n"+
            "原会话目录和权限不变，跨目录访问可能需要审批。同桌同仓的协作席可查看工作公示。";
    }
    private void BrowseRepoClicked(object sender,RoutedEventArgs e)
    {
        var picker=new OpenFolderDialog {Title="选择目标 Git 仓库根目录",Multiselect=false};
        var initial=TargetRepo.Text;
        if(string.IsNullOrWhiteSpace(initial) && (ticket?.To??(ToSeat.SelectedItem as Seat)?.Key) is string key)
            initial=DirectoryOf(key);
        try {
            if(LocalPath(initial) && Directory.Exists(initial)) picker.InitialDirectory=initial;
            var owner=Window.GetWindow(this);
            if((owner==null?picker.ShowDialog():picker.ShowDialog(owner))==true) TargetRepo.Text=picker.FolderName;
        } catch(Exception ex) {ShowError("无法选择目录。"+ex.Message);}
    }
    internal static bool LocalPath(string path)=>path.Length>=3 && char.IsAsciiLetter(path[0]) &&
        path[1]==':' && Path.IsPathFullyQualified(path) && !path.Any(char.IsControl);
    private void PreviewExecution(object work)
    {
        string? target=EditMode==null || string.IsNullOrWhiteSpace(TargetRepo.Text)?null:TargetRepo.Text;
        if(target!=null && (!LocalPath(target) || target.Trim()!=target)) {
            TargetRepo.Focus();
            ShowError("请填写本机 Git 仓库根目录的完整路径，或留空使用原会话目录。");
            return;
        }
        actions.Preview(work,EditMode,target,NativeReview.IsChecked==true);
    }
    private void Buttons()
    {
        var req=ticket;
        bool dispatch=req?.Status=="open";
        bool canRun=New && tab=="task" || dispatch;
        var version=req?.Versions.LastOrDefault();
        bool forSeat=req is {Status:"submitted"} && req.From!="user" && version!=null;
        bool deliver=forSeat && !string.IsNullOrEmpty(version?.DeliveredPath);
        bool copy=forSeat && !deliver;
        bool revise=req?.Status is "blocked" or "clarify" or "declined";
        bool exhausted=req!=null && req.Used>=req.Limit;
        bool accept=version!=null && (req?.Status=="delivered" || req is {Status:"submitted",From:"user"});
        bool needsMode=canRun && !exhausted && data.Mode!="execute";
        var busy=canRun?Occupied(req?.To??(ToSeat.SelectedItem as Seat)?.Key):null;
        bool manage=!Locked && !Parallel;
        EditSection.Visibility=Show(!Locked && canRun && !exhausted && !needsMode);
        if(EditSection.Visibility==Visibility.Visible) DescribePolicy();
        SwitchMode.Visibility=Show(manage && needsMode);
        DecisionGoal.Visibility=Show(manage && Board && !New && actions.PrepareDecision!=null);
        CancelRequest.Visibility=Show(manage && req!=null && req.Status is not ("accepted" or "cancelled"));
        Submit.Visibility=Show(!Locked && !needsMode && (New || dispatch || manage && (forSeat || accept || revise)));
        // During a refresh the whole panel may be disabled. Only the ticket
        // counters tell us whether this specific operation is out of calls.
        bool atLimit=exhausted && (dispatch || deliver || revise);
        Submit.IsEnabled=busy==null && !atLimit;
        Submit.Content=New?(Board?"确认记入决定板":Request?"登记请求":"预览执行"):
            dispatch?"预览派发":copy?"核对共享副本":deliver?"预览回传":revise?"登记返修":"核对并验收";
        CopySection.Visibility=Show(manage && copy);
        if(copy) CopyTarget.Text=$"复制到 {Person(req!.From)} 的工作区　{DirectoryOf(req.From)}\n填写新文件的相对路径，已有文件不会被覆盖。";
        RevisionSection.Visibility=Show(manage && !exhausted && (revise || req?.Status is "submitted" or "delivered"));
        Revise.Visibility=Show(!revise);
        if(Progress) {
            SetNotice("按席位显示当前或最近一项任务。成员自报仅供参考，不能代替授权或验收。");
            return;
        }
        if(Edits) {
            Submit.Content="核对编辑权…";
            Submit.Visibility=Show(!Locked && SelectedEdit is {CanCheck:true});
            SetNotice((viewOnly?"只读回看。":Parallel?"仅核对已结束任务的编辑权。":"圆桌不会代为提交或强制释放文件。")+
                "普通读取无需加锁。修改前申请编辑权，领取提交权后按文件执行 git commit --only。");
            return;
        }
        SetNotice(viewOnly?"只读。请先恢复会话或核对回执。":
            busy!=null && dispatch?$"{busy.Label} {busy.Status}，请返回圆桌查看该席进度。":
            busy!=null?$"{busy.Label} {busy.Status}，请选空闲席位或先核对原任务。":
            Parallel && (Board || req!=null && !dispatch)?"待各席回执核对后可继续管理。现在可向空闲席位派发任务。":
            needsMode?"先切到执行模式，不会调用模型。":
            atLimit?"本请求已达到调用上限。如需继续，请另建请求。":
            copy && exhausted?"仍可复制文件。调用次数已用完，无法回传给请求方。":
            copy?"先核对版本和复制位置。回传给请求方需要另行确认。":
            deliver?$"预览后由你确认回传给 {Person(req!.From)}，占用一次调用。":
            revise?"填写意见并登记后，再单独派发。":
            accept?"请对照验收条件核对交付版本。确认验收后请求结束。":
            canRun?"核对协作编辑和本次审批设置。预览后仍需确认发送。":
            New && Request?"登记只生成编号，不会调用模型。":"登记和查看不会调用模型。");
    }
    private void DecisionGoalClicked(object sender,RoutedEventArgs e)
    {
        if(!Locked && !Parallel && Board && Entries.SelectedItem is Entry {Data:Decision decision})
            actions.PrepareDecision?.Invoke(decision);
    }
    private void SubmitClicked(object sender,RoutedEventArgs e)
    {
        if(Locked || !Submit.IsEnabled || Submit.Visibility!=Visibility.Visible) return;
        if(Edits) {
            if(SelectedEdit is not {CanCheck:true} edit) return;
            var git=edit.GitFiles is {Length:>0}?"\n\n当前 Git 提交权\n"+string.Join("\n",edit.GitFiles):"";
            Ask("核对并尝试释放编辑权",$"{edit.Owner}　·　{edit.Policy}协作编辑\n{edit.Id}\n\n{edit.Root}\n"+
                string.Join("\n",edit.Files)+git+"\n\n请先核实原任务已停下。文件未改动或改动已提交并通过核对时才会释放。未核实的文件仍保留占用。",
                "确认核对",()=>{
                    if(SelectedEdit is {CanCheck:true} current && edit.Matches(current))
                        actions.Save(new {op="round.editCheck",peer,editId=edit.Id,confirmed=true},edit.Id);
                    else ShowError("编辑权状态已变化，请重新核对。");
                });
            return;
        }
        if(New) { SaveForm();return; }
        if(ticket is not { } req) return;
        if(req.Status=="open") {
            PreviewExecution(new {kind="dispatch",requestId=req.Id});
        } else if(req.Status=="submitted" && req.From!="user") {
            if(string.IsNullOrEmpty(req.Versions.LastOrDefault()?.DeliveredPath)) Share(req);
            else actions.Preview(new {kind="return",requestId=req.Id},null,null,false);
        } else if(req.Status is "blocked" or "clarify" or "declined") {
            ReviseClicked(sender,e);
        } else if(req.Status is "submitted" or "delivered" && req.Versions.LastOrDefault() is { } v) {
            Ask("验收交付", $"{req.Id}　{req.Goal}\n\n验收条件\n{req.Acceptance}\n\n"+
                $"版本 v{v.Version}　{v.Bytes:N0} 字节\n交付来源　{v.Root??DirectoryOf(req.To)}\n{v.Path}\n"+
                (v.DeliveredPath==null?"":$"请求方路径　{v.DeliveredPath}\n")+
                $"SHA-256　{v.Sha256}\n\n验证\n{v.Verification}",
                "确认验收",()=>actions.Save(new {op="round.request.accept",peer,requestId=req.Id,
                    version=v.Version,sha256=v.Sha256},req.Id));
        }
    }
    private void SaveForm()
    {
        var goal=Goal.Text.Trim();
        var picked=SelectedSources();
        if(Board) {
            if(picked.Length is <1 or >8) {ShowError("请选择 1 至 8 条原话。");return;}
            if(goal.Length==0) {ShowError("请填写你的决定。");return;}
            actions.Save(new {op="round.decide",peer,text=goal,sources=picked.Select(p=>p.Number).ToArray()},null);
            return;
        }
        if(ToSeat.SelectedItem is not Seat receiver) {ShowError("请选择执行席。");return;}
        var to=receiver.Key;
        var scope=Scope.Text.Trim();var acceptance=Acceptance.Text.Trim();
        if(goal.Length==0) {Goal.Focus();ShowError("请填写执行目标。");return;}
        if(scope.Length==0) {Scope.Focus();ShowError("请填写"+ScopeLabel.Text+"。");return;}
        if(acceptance.Length==0) {Acceptance.Focus();ShowError("请填写验收条件。");return;}
        if(!Request) {
            PreviewExecution(new {kind="task",to,goal,scope,acceptance});
            return;
        }
        if(FromSeat.SelectedItem is not Seat requester) {ShowError("请选择请求方。");return;}
        if(requester.Key!="user" && (picked.Length!=1 || picked[0].Author!=requester.Key)) {
            ShowError("请选一条请求方的原话作为依据。");return;
        }
        if(!int.TryParse(Limit.Text,out var limit) || limit is <1 or >100) {
            ShowError("调用上限须为 1 至 100 的整数。");return;
        }
        int? source=requester.Key=="user"?null:picked[0].Number;
        actions.Save(new {op="round.request.create",peer,from=requester.Key,to,goal,scope,acceptance,source,limit},null);
    }
    private void Share(Ticket req)
    {
        if(req.Versions.LastOrDefault() is not { } v) return;
        var path=Destination.Text.Trim();
        if(path.Length==0) {Destination.Focus();ShowError("请填写目标相对路径。");return;}
        Ask("跨工作区共享", $"{req.Id}　版本 v{v.Version}　{v.Bytes:N0} 字节\nSHA-256　{v.Sha256}\n\n"+
            $"从 {Person(req.To)} 复制\n{v.Root??DirectoryOf(req.To)}\n{v.Path}\n\n"+
            $"写入 {Person(req.From)} 的工作区\n{DirectoryOf(req.From)}\n{path}\n\n"+
            "仅复制这一版，不覆盖已有文件。回传给接收会话需再次确认。","确认复制这一版",
            ()=>actions.Save(new {op="round.request.share",peer,requestId=req.Id,version=v.Version,
                sha256=v.Sha256,path,confirmed=true},req.Id));
    }
    private void ReviseClicked(object sender,RoutedEventArgs e)
    {
        if(ticket is not { } req) return;
        var feedback=Feedback.Text.Trim();
        if(feedback.Length==0) {Feedback.Focus();ShowError("请填写返修或澄清意见。");return;}
        actions.Save(new {op="round.request.revise",peer,requestId=req.Id,version=req.Versions.LastOrDefault()?.Version,feedback},req.Id);
    }
    private void CancelClicked(object sender,RoutedEventArgs e)
    {
        if(ticket is not { } req) return;
        Ask("取消请求", $"{req.Id}　{req.Goal}\n\n取消后不能继续派发。已交付的文件和消息会保留。","确认取消请求",
            ()=>actions.Save(new {op="round.request.cancel",peer,requestId=req.Id},req.Id));
    }
    private void Ask(string title,string text,string action,Action onConfirm)
    {
        ConfirmHeading.Text=title;ConfirmBody.Text=text;
        ConfirmLocal.Content=action;
        confirmed=onConfirm;
        Confirmation.Visibility=Visibility.Visible;
        Reject.Focus();
        ConfirmBody.ScrollToHome();
    }
    private void HideConfirmation()
    {
        confirmed=null;
        Confirmation.Visibility=Visibility.Collapsed;
    }
    private void RejectClicked(object sender,RoutedEventArgs e)=>HideConfirmation();
    private void ConfirmClicked(object sender,RoutedEventArgs e)
    {
        var commit=confirmed;
        HideConfirmation();
        if(!Locked && (!Parallel || Edits)) commit?.Invoke();
    }
    internal void Saved(Snapshot snapshot,Source[] posts,string? select,string phase,RoundView.Execution[] running)
    {
        if(drafting) drafts.Remove((peer,tab));
        drafting=false;
        sources=posts;
        executions=running;
        LoadChanges(snapshot,select);
        SetNotice(phase);
    }
    private void SetNotice(string text)
    {
        Notice.Text=text;
        Notice.Foreground=(Brush)FindResource("Muted");
    }
    internal void ShowError(string message)
    {
        Notice.Text=message;
        Notice.Foreground=Brushes.SandyBrown;
    }
    private void SwitchClicked(object sender,RoutedEventArgs e)=>actions.Switch();
    private void JumpClicked(object sender,RoutedEventArgs e)=>actions.Jump((int)((Button)sender).Tag);
    private void BackClicked(object sender,RoutedEventArgs e)=>actions.Close();
    private void PanelKeyDown(object sender,KeyEventArgs e)
    {
        if(e.Key!=Key.Escape || FromSeat.IsDropDownOpen || ToSeat.IsDropDownOpen || EditPolicy.IsDropDownOpen) return;
        if(confirmed!=null) HideConfirmation(); else actions.Close();
        e.Handled=true;
    }
}
