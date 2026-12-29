using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;

namespace YuanTable;

// Editor for one immutable snapshot. Only the desk can grant a new revision.
// Manual dispatch and scoped coordination each have a separate preview.
public partial class CooperationWindow : Window
{
    internal record SummaryInfo(string Stage,int Used,int Total,string? Stop,int Waiting,int Done,int Count,long? Deadline,bool Exhausted,
        bool Live=false,string? Reason=null,int Blocked=0,string? Result=null,int? ResultVersion=null,bool Organized=false);
    internal record Delivery(string Subject,object Work,string? Edit=null,string? Repo=null,bool Review=false);
    internal record DecisionSource(int Number,string Text)
    {
        internal int[] Sources {get;init;}=[];
        public string Caption=>$"#{Number} · {Text.Split('\n',2)[0].Trim()}";
        public string Goal=>$"落实决定 #{Number}"+(Sources.Length==0?"":"（来源 #"+string.Join("、#",Sources)+"）")+"　"+Text;
    }
    private record Person(string Key,string Label,int Used,bool Missing);
    private record Member(string Key,int Cap,string Bias);
    private record Step(int No,string To,string Goal,string Scope,string Acceptance,int[] After,bool Gate,
                         bool Locked,bool Review,string Edit,string Repo,int? SupportFor=null,string? Direction=null,int[]? Sequence=null);
    private record Spec(string Goal,string Scope,string Leader,int Total,int Minutes,Member[] Members,List<Step> Steps);
    private record State(int No,int? Input,bool Complete,bool Gate,string Message,bool Ready,string? Report,string? Notice,
        int? Check=null,string? Blocked=null,string? Feedback=null);
    private record Entry(long At,string Text);
    private record Proposal(int Number,string Goal,string By)
    {
        public string Caption=>$"#{Number} · {By} · {Goal.Split('\n')[0]}";
    }
    private record Snapshot(string Stamp,string Stage,string? Id,int Revision,bool Busy,bool Paused,
        Spec? Spec,SummaryInfo? Info,Person[] Members,State[] Rows,Entry[] History,Proposal[] Proposals,Outcome? Outcome=null);
    private record Tile(int No,string Title,string Subtitle);
    private readonly string peer;
    private readonly bool archiveOnly;
    private readonly Func<object,Task<JsonElement>> request;
    private readonly Dictionary<string,(TextBox cap,ComboBox bias)> limits=new();
    private readonly JsonSerializerOptions json=new(JsonSerializerDefaults.Web);
    private Snapshot doc=null!;
    private Spec spec=null!;
    private string baseline="";
    private int? selected;
    private string? token,suggested;
    private bool updating,inFlight,runConfirmation,returnToDesk;
    private bool Editing=>doc.Stage!="active";
    private static Visibility ShowIf(bool value)=>value?Visibility.Visible:Visibility.Collapsed;
    private static string Local(long ms)=>DateTimeOffset.FromUnixTimeMilliseconds(ms).LocalDateTime.ToString("MM-dd HH:mm");
    private string Label(string key)=>doc.Members.FirstOrDefault(x=>x.Key==key)?.Label??"成员已变更";
    internal Delivery? Result {get;private set;}

    internal CooperationWindow(Func<object,Task<JsonElement>> request,string peer,string title,JsonElement view,bool archive=false,
        DecisionSource[]? decisions=null)
    {
        this.request=request;
        this.peer=peer;
        archiveOnly=archive;
        InitializeComponent();
        Closing+=(_,e)=>e.Cancel=inFlight || !archiveOnly && Result==null && !CanDiscard();
        if(archiveOnly) {
            doc=view.Deserialize<Snapshot>(json)!;
            var card=doc.Outcome??throw new InvalidOperationException("找不到归档成果。");
            Heading.Text=Title="归档成果 · "+title;
            NextStep.Text="已归档 · 仅供回看";
            PhaseBar.Visibility=BoundaryStrip.Visibility=Visibility.Collapsed;
            Summary.Text="计划已结束 · 只读回看";
            TaskColumn.MinWidth=0;TaskColumn.Width=new GridLength(0);
            TaskSidebar.Visibility=PlanActions.Visibility=RefreshButton.Visibility=Visibility.Collapsed;
            DisplayOutcome(card);
            return;
        }
        Heading.Text=Title="协作计划 · "+title;
        DecisionPicker.SelectionChanged+=(_,_)=>UpdateDecisionHint();
        Goal.TextChanged+=(_,_)=>UpdateDecisionHint();
        Scope.TextChanged+=(_,_)=>UpdateBounds();
        Total.TextChanged+=(_,_)=>UpdateBounds();
        EditPolicy.SelectionChanged+=(_,_)=>UpdateAccess();
        Assignee.SelectionChanged+=(_,_)=>{
            if(selected!=null && Assignee.SelectedItem is Person person)
                StepTitle.Text=$"任务 {selected} · {person.Label}";
        };
        foreach(var toggle in new[]{Review,Locked,Gate}) {
            toggle.Checked+=(_,_)=>UpdateAccess();
            toggle.Unchecked+=(_,_)=>UpdateAccess();
        }
        DecisionPicker.ItemsSource=decisions;
        if(decisions is {Length:>0}) DecisionPicker.SelectedIndex=0;
        Reload(view);
    }

    // Keep the existing dialog's ownership, close guards and private name
    // scope. Align it to the desk rather than centering a fixed-size form.
    // Prefer the message column, then borrow space from the list first.
    internal void ShowWorkspace(Grid body)
    {
        if(body.IsVisible && body.ActualHeight>=MinHeight && body.ActualWidth>=MinWidth &&
           body.ColumnDefinitions.Count==3 && PresentationSource.FromVisual(body)?.CompositionTarget is {} target) {
            var cols=body.ColumnDefinitions;
            var right=cols[2].ActualWidth;
            var left=cols[0].ActualWidth;
            var width=Math.Max(MinWidth,Math.Min(body.ActualWidth,Math.Max(800,cols[1].ActualWidth)));
            var start=Math.Clamp(body.ActualWidth-right-width,0,left);
            var origin=target.TransformFromDevice.Transform(body.PointToScreen(new Point(start,0)));
            WindowStartupLocation=WindowStartupLocation.Manual;
            WindowStyle=WindowStyle.None;
            ResizeMode=ResizeMode.NoResize;
            Left=origin.X; Top=origin.Y;
            Width=width; Height=body.ActualHeight;
        }
        ShowDialog();
    }

    protected override void OnKeyDown(KeyEventArgs e)
    {
        base.OnKeyDown(e);
        if(e.Handled || e.Key!=Key.Escape || inFlight)return;
        e.Handled=true;
        if(ReviewPage.Visibility==Visibility.Visible) OverviewClicked(this,e);
        else Close();
    }

    private void UpdateBounds()
    {
        var total=ReadNumber(Total);
        var used=doc.Info?.Used??0;
        BudgetText.Text=total>0 && used<=total?$"剩余 {total-used} / {total} 次":$"请核对预算 · 已用 {used} 次";
        BoundaryText.Text=string.IsNullOrWhiteSpace(Scope.Text)?"尚未填写，请说明本次可做的事和可共享材料。":
            Scope.Text.ReplaceLineEndings(" ");
    }
    private void UpdateAccess()
    {
        AccessLine.Text=string.Join("　·　",
            EditPolicy.SelectedIndex switch {1=>"常规编辑",2=>"严格编辑",_=>"文件协作关闭"},
            Review.IsChecked==true?"圆桌审批开启":"圆桌审批关闭",
            Gate.IsChecked==true?"人工验收":"无人工节点",
            Locked.IsChecked==true?"指定分工":"可协商");
    }
    private void ShowNextStep()
    {
        if(archiveOnly)return;
        var info=doc.Info;
        var phase=Editing?PlanPhase:info?.Result=="passed"?EndPhase:
            info?.Result is "due" or "shelved" || info?.Waiting>0?ReviewPhase:RunPhase;
        foreach(var item in new[]{PlanPhase,RunPhase,ReviewPhase,EndPhase})
            item.Foreground=(Brush)FindResource(item==phase?"Mint":"Muted");
        NextStep.Text=(ReviewPage.Visibility==Visibility.Visible,info) switch {
            (true,_) when token!=null=>runConfirmation?"核对后才能开始自动派发":"批准仅保存计划，派发另行确认",
            (_, {Waiting:>0})=>$"有 {info!.Waiting} 项等你验收 · 从左侧选任务查看回报",
            _ when doc.Busy=>"有在途任务或待核对回执 · 请回桌查看",
            (_, {Result:"passed"})=>"已验收 · 点「结束计划」归档，Git 合并另行核对",
            (_, {Result:"due"})=>"查看最终成果，选择通过、搁置或返修",
            (_, {Result:"shelved"})=>"已搁置 · 可继续验收或要求返修",
            (_, {Live:true})=>"自主协调中 · 可接管或增加验收节点",
            (_, {Count:>0}) when !Editing && info!.Count==info.Done=>"回报已齐 · 点「核对成果」汇总",
            _ when doc.Paused=>"本桌已暂停派发 · 回到对话可恢复",
            (_, {Exhausted:true})=>"服务商额度耗尽 · 请核对后重新批准",
            _ when Editing && spec.Steps.Count==0=>"填写目标与共享边界，添加任务或请成员协商",
            _ when Editing=>"核对每项分工、前置任务和验收条件，再点「核对计划」",
            (_, {Blocked:>0} or {Stop.Length:>0} or {Reason.Length:>0})=>"请核对暂停原因与任务状态",
            _=>"选择任务预览派发，或核对自主协调"
        };
    }

    internal void ShowGate(int input)
    {
        if(!Editing && doc.Rows.FirstOrDefault(r=>r.Gate && r.Input==input) is { } step)
            SelectStep(step.No);
        else Note.Text="这项验收已处理或发生变化，请核对当前计划。";
    }

    internal void ShowPendingReview()
    {
        if(Editing || archiveOnly)return;
        if(doc.Info?.Result is "due" or "shelved" or "passed") ShowCurrentOutcome();
        else if(doc.Info is {Waiting:>0} && doc.Rows.FirstOrDefault(r=>r.Gate && r.Input!=null)?.Input is int input)
            ShowGate(input);
    }

    private void Reload(JsonElement view,int? focus=null)
    {
        doc=view.Deserialize<Snapshot>(json)!;
        var initial=doc.Spec??new Spec("","",doc.Members.FirstOrDefault(p=>!p.Missing)?.Key??"",8,0,
            doc.Members.Select(p=>new Member(p.Key,p.Missing?0:8,"正常")).ToArray(),[]);
        Bind(initial);
        baseline=Fingerprint();
        var info=doc.Info;
        Summary.Text=(info==null?"新计划 · 可手动分工，也可先请成员提议":
            $"{(Editing?"草稿":"已批准")} · 已用 {info.Used}/{info.Total} 次 · 完成 {info.Done}/{info.Count} 项"+
            (info.Waiting==0?"":$" · 待验收 {info.Waiting} 项")+(info.Deadline is long due?" · 截至 "+Local(due):"")+
            (info.Stop is {Length:>0}?"\n"+info.Stop:""))+(doc.Paused?" · 本桌已暂停派发":"");
        Note.Text=doc.Info?.Reason is {Length:>0} reason?reason:doc.Busy?"有任务或回执待处理，关闭此窗口可回桌审批。":"";
        if(focus.HasValue) SelectStep(focus.Value);
    }

    private void Bind(Spec data)
    {
        spec=data;
        selected=null;
        Goal.Text=spec.Goal;
        ChooseDecision.Visibility=ShowIf(Editing && DecisionPicker.Items.Count>0);
        DecisionPanel.Visibility=Visibility.Collapsed;
        Scope.Text=spec.Scope;
        Total.Text=spec.Total.ToString();
        Minutes.Text=spec.Minutes.ToString();
        foreach(var choice in new[]{Leader,Assignee,Planner}) {
            choice.DisplayMemberPath=nameof(Person.Label);
            choice.SelectedValuePath=nameof(Person.Key);
            choice.ItemsSource=doc.Members.Where(p=>!p.Missing).ToArray();
        }
        Leader.SelectedValue=Planner.SelectedValue=spec.Leader;
        Roster.Children.Clear();
        limits.Clear();
        foreach(var m in spec.Members) {
            var person=doc.Members.Single(x=>x.Key==m.Key);
            var row=new DockPanel{Margin=new(0,8,0,0)};
            var bias=new ComboBox{Width=88,Height=34,ItemsSource=new[]{"节省","正常","优先"},SelectedItem=m.Bias};
            var cap=new TextBox{Text=m.Cap.ToString(),Width=64,MaxLength=3,Margin=new(6,0,10,0)};
            limits[m.Key]=(cap,bias);
            DockPanel.SetDock(bias,Dock.Right);
            DockPanel.SetDock(cap,Dock.Right);
            row.Children.Add(bias);row.Children.Add(cap);
            row.Children.Add(new TextBlock{Text=person.Label+(person.Missing?"（缺席）":"")+"　已用 "+person.Used+" /",
                TextTrimming=TextTrimming.CharacterEllipsis,VerticalAlignment=VerticalAlignment.Center});
            Roster.Children.Add(row);
        }
        Proposals.DisplayMemberPath=nameof(Proposal.Caption);
        Proposals.ItemsSource=doc.Proposals.Reverse().ToArray();
        Proposals.SelectedIndex=doc.Proposals.Length>0?0:-1;
        Proposals.Visibility=ImportButton.Visibility=ShowIf(doc.Proposals.Length>0);
        Suggested.Visibility=Visibility.Collapsed;
        suggested=null;
        Basics.IsEnabled=StepFields.IsEnabled=Editing;
        Save.Visibility=Preview.Visibility=Advice.Visibility=AddButton.Visibility=RemoveButton.Visibility=ShowIf(Editing);
        Save.IsEnabled=Preview.IsEnabled=!doc.Busy;
        Consult.IsEnabled=!doc.Paused && !doc.Busy && doc.Info?.Exhausted!=true;
        End.Visibility=ShowIf(doc.Id!=null);
        End.Style=(Style)FindResource(doc.Info?.Result=="passed" ? (object)"Primary" : typeof(Button));
        Revise.Visibility=ShowIf(!Editing || doc.Info?.Exhausted==true);
        Revise.IsEnabled=End.IsEnabled=!doc.Busy;
        HistoryButton.IsEnabled=doc.History.Length>0;
        bool live=doc.Info?.Live==true;
        bool done=doc.Info is {Count:>0} state && state.Done==state.Count;
        bool finished=doc.Info?.Result!=null;
        ShowOutcome.Visibility=ShowIf(!Editing&&finished);
        ShowOutcome.Content=doc.Outcome?.Heading;
        Collect.Visibility=ShowIf(!Editing&&done&&!finished&&!doc.Busy&&!live);
        RunPanel.Visibility=ShowIf(!Editing&&!live&&!done);
        RunPreview.IsEnabled=!doc.Paused&&!doc.Busy&&string.IsNullOrEmpty(doc.Info?.Stop);
        Organize.IsEnabled=doc.Info?.Organized!=true && doc.Rows.All(r=>r.Input==null);
        Organize.IsChecked=false;
        Takeover.Visibility=ShowIf(live);
        Revise.IsEnabled=End.IsEnabled=!doc.Busy&&!live;
        Guide.Text=Editing?"批准计划只保存分工和预算。批准后可逐项派发，或另行确认自主协调。":
            live?"已启动自主协调。可随时加验收节点或接管。":"从左侧打开任务，检查前置条件、派发或验收。修改计划会撤销原批准。";
        ListSteps();
        UpdateBounds();
        Page(Overview);
    }

    private void ChooseDecisionClicked(object sender,RoutedEventArgs e)
    {
        if(!Editing || archiveOnly || !DecisionPicker.HasItems) return;
        DecisionPanel.Visibility=ShowIf(DecisionPanel.Visibility!=Visibility.Visible);
        if(DecisionPanel.Visibility==Visibility.Visible) {
            UpdateDecisionHint();
            DecisionPicker.ScrollIntoView(DecisionPicker.SelectedItem);
            DecisionPicker.Focus();
        }
    }

    private void UpdateDecisionHint()
    {
        if(DecisionPanel.Visibility!=Visibility.Visible) return;
        var decision=DecisionPicker.SelectedItem as DecisionSource;
        BringDecision.IsEnabled=decision!=null && Goal.Text.Length==0 && decision.Goal.Length<=Goal.MaxLength;
        DecisionHint.Text=decision==null?"请选择一条决定。":
            Goal.Text.Length>0?"已保留原目标。可从上方复制需要的文字，手动补入目标。":
            decision.Goal.Length>Goal.MaxLength?$"带上出处后超过 {Goal.MaxLength} 字，可从上方复制需要的部分。":
            "仅填入总目标，不附带来源原话，不会自动派发。";
    }

    private void BringDecisionClicked(object sender,RoutedEventArgs e)
    {
        if(!Editing || archiveOnly || Goal.Text.Length>0 ||
            DecisionPicker.SelectedItem is not DecisionSource decision || decision.Goal.Length>Goal.MaxLength) return;
        Goal.Text=decision.Goal;
        DecisionPanel.Visibility=Visibility.Collapsed;
        Goal.Focus();
        Goal.CaretIndex=Goal.Text.Length;
        Note.Text=$"已带入决定 #{decision.Number}，可编辑。尚未保存或派发。";
    }

    private void Page(StackPanel page)
    {
        foreach(var panel in new[]{Overview,StepPage,ReviewPage,OutcomePage}) panel.Visibility=ShowIf(panel==page);
        PlanActions.Visibility=ShowIf(!archiveOnly && page!=ReviewPage);
        Scroll.ScrollToTop();
        if(page!=ReviewPage){token=null;runConfirmation=false;}
        ShowNextStep();
    }
    private void ListSteps()
    {
        updating=true;
        Steps.ItemsSource=spec.Steps.Select(s=>new Tile(s.No,$"{s.No}　{Label(s.To)} · {s.Goal.Split('\n')[0]}",
            (Editing?(s.After.Length==0?"可独立开始":"等任务 "+string.Join("、",s.After)):
                doc.Rows.Single(r=>r.No==s.No).Message)+(s.Gate?" · 人工验收":"")+(s.Locked?" · 指定":""))).ToArray();
        updating=false;
    }
    private static int ReadNumber(TextBox field)=>int.TryParse(field.Text,out var n)?n:-1;
    private void Capture()
    {
        if(!Editing)return;
        if(selected is int no) {
            var index=spec.Steps.FindIndex(s=>s.No==no);
            var after=Dependencies.Children.OfType<CheckBox>().Where(b=>b.IsChecked==true).Select(b=>(int)b.Tag).Order().ToArray();
            spec.Steps[index]=new(no,(string?)Assignee.SelectedValue??"",JobGoal.Text,JobScope.Text,Acceptance.Text,after,
                Gate.IsChecked==true,Locked.IsChecked==true,Review.IsChecked==true,
                EditPolicy.SelectedIndex switch {1=>"normal",2=>"strict",_=>""},Repository.Text,
                spec.Steps[index].SupportFor,spec.Steps[index].Direction,spec.Steps[index].Sequence);
        }
        spec=spec with{Goal=Goal.Text,Scope=Scope.Text,Leader=(string?)Leader.SelectedValue??"",
            Total=ReadNumber(Total),Minutes=ReadNumber(Minutes),Members=spec.Members.Select(m=>{
                var (cap,bias)=limits[m.Key];
                return new Member(m.Key,ReadNumber(cap),(string)bias.SelectedItem);
            }).ToArray()};
    }
    private string Fingerprint(){Capture();return JsonSerializer.Serialize(spec,json);}
    private bool Ask(string text)=>MessageBox.Show(this,text,"协作计划",MessageBoxButton.OKCancel,
        MessageBoxImage.Question,MessageBoxResult.Cancel)==MessageBoxResult.OK;
    private bool CanDiscard()=>!Editing || baseline==Fingerprint() || Ask("放弃尚未保存的计划修改？");
    private void OverviewClicked(object sender,RoutedEventArgs e)
    {
        Capture(); selected=null;ListSteps();Page(Overview);
    }
    private void SelectStep(int no)
    {
        Steps.SelectedItem=Steps.Items.OfType<Tile>().Single(t=>t.No==no);
        Steps.ScrollIntoView(Steps.SelectedItem);
    }
    private void StepChanged(object sender,SelectionChangedEventArgs e)
    {
        if(updating || Steps.SelectedItem is not Tile tile)return;
        Capture();
        selected=tile.No;
        if(Editing){
            ListSteps();
            updating=true;
            SelectStep(tile.No);
            updating=false;
        }
        Page(StepPage);
        var s=spec.Steps.Single(v=>v.No==tile.No);
        StepTitle.Text=$"任务 {s.No} · {Label(s.To)}";
        Assignee.SelectedValue=s.To;
        JobGoal.Text=s.Goal;
        JobScope.Text=s.Scope;
        Acceptance.Text=s.Acceptance;
        Locked.IsChecked=s.Locked;
        Gate.IsChecked=s.Gate;
        Review.IsChecked=s.Review;
        EditPolicy.SelectedIndex=s.Edit switch {"strict"=>2,"normal"=>1,_=>0};
        Repository.Text=s.Repo;
        UpdateAccess();
        Dependencies.Children.Clear();
        foreach(var item in spec.Steps.Where(t=>t.No!=s.No)) {
            Dependencies.Children.Add(new CheckBox{Tag=item.No,IsChecked=s.After.Contains(item.No),
                Content=new TextBlock{Text=$"{item.No} · {Label(item.To)} · {item.Goal}",TextWrapping=TextWrapping.Wrap}});
        }
        if(spec.Steps.Count==1)Dependencies.Children.Add(new TextBlock{Text="暂时没有其他任务。"});
        var row=Editing?null:doc.Rows.Single(r=>r.No==s.No);
        StepOptions.IsExpanded=Editing || string.IsNullOrEmpty(row?.Report);
        StateLabel.Text=(row==null?"手动派发时，未设人工验收则按核实的回报放行。自主协调另核对交付版本。":
            row.Message+(row.Notice is {Length:>0}?" · "+row.Notice:""))+
            (s.SupportFor!=null?$"\n协助任务 {s.SupportFor}，仅文字 · {s.Direction}":"")+
            (string.IsNullOrEmpty(row?.Feedback)?"":"\n返修意见　"+row.Feedback)+
            (row?.Gate==true && row.Blocked!=null?"\n通过后按你核对的结果放行，未登记的正文不会传给下游。":"")+
            (row?.Input!=null && !doc.Busy && doc.Info?.Live!=true?"\n退回重做时，可在回报下方填写一行返修意见。":"");
        Report.Text=row?.Report??"";
        Report.Visibility=ShowIf(Report.Text.Length>0);
        bool live=doc.Info?.Live==true;
        Dispatch.Visibility=ShowIf(row?.Ready==true&&!live&&s.SupportFor==null);
        Dispatch.IsEnabled=!doc.Paused;
        Insert.Visibility=ShowIf(row!=null && !s.Gate && !row.Complete && !row.Gate);
        Accept.Visibility=ShowIf(row?.Gate==true);
        Retry.Visibility=ShowIf(row?.Input!=null && !doc.Busy&&!live);
        RevisionNote.Clear();
        RevisionNote.Visibility=Retry.Visibility;
        ReviewEvidence.Visibility=ShowIf(row?.Check!=null);
        ReviewEvidence.Text=row?.Check is int prior?"前置任务 "+prior+"\n"+doc.Rows.Single(r=>r.No==prior).Report:"";
        ManualCheck.Visibility=ShowIf(row?.Check!=null&&!live&&!doc.Busy);
    }
    private void AddClicked(object sender,RoutedEventArgs e)
    {
        Capture();
        if(spec.Steps.Count>=40){Note.Text="每份计划至多 40 项。";return;}
        int no=spec.Steps.Select(s=>s.No).DefaultIfEmpty().Max()+1;
        var target=spec.Members.FirstOrDefault(m=>m.Cap>0 && !spec.Steps.Any(s=>s.To==m.Key))?.Key??spec.Leader;
        spec.Steps.Add(new(no,target,"",spec.Scope,"",[],false,true,false,"",""));
        selected=null;ListSteps();SelectStep(no);
        JobGoal.Focus();
    }
    private void RemoveClicked(object sender,RoutedEventArgs e)
    {
        if(spec.Steps.Any(s=>s.After.Contains(selected!.Value))){Note.Text="还有任务依赖本项，请先解除相关依赖。";return;}
        spec.Steps.RemoveAll(s=>s.No==selected);
        selected=null;OverviewClicked(sender,e);
    }
    private async Task Run(Func<Task> act)
    {
        if(inFlight)return;
        Shell.IsEnabled=false;inFlight=true;Note.Text="";
        try{await act();}
        catch(Exception ex){Note.Text=ex.Message;}
        finally{Shell.IsEnabled=true;inFlight=false;}
        if(Result!=null || returnToDesk)Close();
    }
    private Task<JsonElement> Call(string op,int? no=null,int? input=null,int? number=null)
    {
        Capture();
        return request(new {op="round.coop."+op,peer,stamp=doc.Stamp,token,no,input,number,
            organize=Organize.IsChecked==true,parallel=ParallelWork.IsChecked==true,feedback=op=="retry"?RevisionNote.Text:null,
            spec=op is "save" or "merge" or "preview"?JsonSerializer.SerializeToElement(spec,json):(JsonElement?)null,
            confirmed=op is "approve" or "end" or "gate" or "retry" or "accept" or "revise" or "start" or "takeover" or "collect"});
    }
    private async void RefreshClicked(object sender,RoutedEventArgs e)
    {
        if(CanDiscard())await Run(async()=>Reload(await Call("view")));
    }
    private void CloseClicked(object sender,RoutedEventArgs e)=>Close();
    private async void SaveClicked(object sender,RoutedEventArgs e)=>await Run(async()=>{
        Reload(await Call("save"),selected);Note.Text="草稿已保存。";
    });
    private async void ConsultClicked(object sender,RoutedEventArgs e)=>await Run(async()=>{
        if(Planner.SelectedValue is not string to || ReadNumber(limits[to].cap)<=0)
            throw new InvalidOperationException("请选择有可用次数的提案成员。");
        Reload(await Call("save"));
        Result=new("协商分工 · 提案席 "+Label(to),new {kind="plan",to,projectId=doc.Id,version=doc.Revision});
    });
    private async void ImportClicked(object sender,RoutedEventArgs e)=>await Run(async()=>{
        if(Proposals.SelectedItem is not Proposal item)return;
        var data=await Call("merge",number:item.Number);
        Bind(data.GetProperty("spec").Deserialize<Spec>(json)!);
        suggested=data.GetProperty("suggested").GetString();
        if(suggested!=null){
            Suggested.Content="采纳计划负责人 · "+Label(suggested);
            Suggested.Visibility=Visibility.Visible;
        }
        Note.Text="已补齐 "+data.GetProperty("added").GetInt32()+" 项，请逐项检查，当前尚未保存。";
    });
    private void LeaderClicked(object sender,RoutedEventArgs e)
    {
        if(suggested!=null)Leader.SelectedValue=suggested;
        Suggested.Visibility=Visibility.Collapsed;
    }
    private async void PreviewClicked(object sender,RoutedEventArgs e)=>await Run(async()=>{
        var data=await Call("preview");
        var key=data.GetProperty("token").GetString();
        Display("核对协作计划",data.GetProperty("detail").GetString()!,key);
    });
    private void Display(string title,string body,string? key=null)
    {
        selected=null;ListSteps();Page(ReviewPage);
        runConfirmation=false;
        ConfirmPlan.Content="批准计划";
        token=key;
        ShowNextStep();
        ReviewTitle.Text=title;
        ReviewContent.Text=body;
        ConfirmPlan.Visibility=ShowIf(key!=null);
    }
    private async void ConfirmClicked(object sender,RoutedEventArgs e)=>await Run(async()=>{
        if(runConfirmation){
            Reload(await Call("start"));
            if(doc.Info?.Live==true)returnToDesk=true;
            return;
        }
        Reload(await Call("approve"));Note.Text="已批准。可按项派发或核对自主协调。";
    });
    private void HistoryClicked(object sender,RoutedEventArgs e)
    {
        Capture();
        Display("最近 100 条记录",string.Join("\n\n",doc.History.Select(h=>Local(h.At)+"　"+h.Text)));
    }
    private void DispatchClicked(object sender,RoutedEventArgs e)
    {
        var s=spec.Steps.Single(v=>v.No==selected);
        Result=new($"任务 {s.No} · 任务执行人 {Label(s.To)}",
            new{kind="task",to=s.To,stepNo=s.No,projectId=doc.Id,version=doc.Revision},
            s.Edit==""?null:s.Edit,s.Repo==""?null:s.Repo,s.Review);
        Close();
    }
    private async Task Change(string op,string prompt)
    {
        if(!Ask(prompt))return;
        await Run(async()=>{
            var no=op is "accept" or "retry" or "gate"?selected:null;
            Reload(await Call(op,no,doc.Rows.FirstOrDefault(r=>r.No==no)?.Input),no);
            if(op=="accept" && doc.Info?.Live==true && doc.Busy)returnToDesk=true;
        });
    }
    private async void EndClicked(object sender,RoutedEventArgs e)=>await Change("end","结束计划并放弃未保存修改？保留已保存的记录。未完成项将不再受该计划跟踪，之后可单独派发。");
    private async void ReviseClicked(object sender,RoutedEventArgs e)=>await Change("revise","撤销计划批准并回到已保存的草稿？保留计时起点和已用次数。修改任务会使该项及下游需要重新派发。");
    private async void InsertClicked(object sender,RoutedEventArgs e)=>await Change("gate","在任务 "+selected+" 增加人工验收？下游须等你通过后才能派发。");
    private async void AcceptClicked(object sender,RoutedEventArgs e)=>await Change("accept","通过任务 "+selected+" 当前这份回报的验收？"+
        (doc.Info?.Live==true?"后续任务将按已确认的协调范围继续。":"不会自动派发。"));
    private async void RetryClicked(object sender,RoutedEventArgs e)=>await Change("retry","退回任务 "+selected+" 及全部下游？需重新派发并重新验收，不返还已用次数。");
}
