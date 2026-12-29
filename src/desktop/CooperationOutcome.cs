using System.Windows;
using System.Windows.Controls;

namespace YuanTable;

public partial class CooperationWindow
{
    internal record CommitChange(string Id,string[] Files);
    internal record DeliveryRevision(int Input,int Version,string[] Commits);
    private record CommitChoice(int No,string Label,int? Input=null,string? Id=null)
    {
        public static IEnumerable<CommitChoice> For(Part part)
        {
            var rows=part.Revisions??[new DeliveryRevision(part.Input,part.Version,part.Commits)];
            var count=rows.Sum(r=>r.Commits.Length);
            if(count==0)yield break;
            var prefix=$"任务 {part.No} · ";
            var range=rows[0].Version==part.Version?$"v{part.Version}":$"v{rows[0].Version} → v{part.Version}";
            if(part.Commits.Length>0 && rows[^1].Input==part.Input)
                yield return new(part.No,$"{prefix}累计差异 · {range} · {count} 笔");
            foreach(var r in rows)
                foreach(var id in r.Commits)
                    yield return new(part.No,$"{prefix}v{r.Version} · {id[..Math.Min(12,id.Length)]}",r.Input,id);
        }
    }
    internal record Part(int No,string By,string Goal,int Input,int Version,string? Id,string Product,
        string Verification,string Open,string[] Files,string[] Commits,CommitChange[] Changes,long? Approved,string[] ReviewedBy,
        DeliveryRevision[]? Revisions=null)
    {
        public string Caption=>$"任务 {No} · {By} · {Goal.Split('\n')[0]}";
        public string Detail {
            get {
                var lines=new List<string>{$"{Caption}　{Id} v{Version} · 原任务 #{Input}","成果　"+Product,
                    "验证　"+Verification,"未解决　"+Open};
                if(Approved!=null)lines.Add("用户节点　已通过");
                if(ReviewedBy.Length>0)lines.Add("需求方核验　"+string.Join("、",ReviewedBy));
                lines.Add(Files.Length>0?"交接文件　"+string.Join("、",Files):"无登记的文件交接");
                if(Commits.Length==0 && Revisions?.Any(r=>r.Commits.Length>0)==true)
                    lines.Add("本版没有可核实的提交，仅可逐笔查看此前交付。");
                if(Revisions!=null)foreach(var rev in Revisions.Where(r=>r.Input!=Input))
                    lines.Add($"此前交付 v{rev.Version}　"+string.Join("、",rev.Commits.Select(id=>id[..Math.Min(12,id.Length)])));
                lines.AddRange(Commits.Select(id=>"本版提交　"+id+
                    (Changes.FirstOrDefault(c=>c.Id==id) is { } delta?"\n变更文件　"+string.Join("、",delta.Files):"")));
                return string.Join("\n",lines);
            }
        }
    }
    internal record Outcome(string Stamp,string Plan,string Goal,string Leader,int Version,string State,long Time,Part[] Parts,int After=0)
    {
        // Only the current card may borrow a live budget or offer a next step.
        // The archived detail endpoint returns the saved card without the feed's archived flag.
        internal SummaryInfo? Info {get;init;}
        internal bool Busy {get;init;}
        internal bool ReadOnly {get;init;}
        internal bool OutsideExecution {get;init;}
        internal bool Historical {get;init;}
        private bool Active=>Current && !Archived && !Historical;
        internal bool Matches(SummaryInfo? info)=>!Archived && info is {Stage:"active",Result:"due" or "shelved" or "passed"} &&
            info.Result==State && info.ResultVersion==Version;
        internal bool SameVersion(Outcome? other)=>other!=null && Plan==other.Plan && Version==other.Version && Stamp==other.Stamp;
        public string Heading=>$"成果 v{Version} · "+(State switch {
            "passed" when Active=>"已验收，待结束计划",
            "passed"=>"已验收","repair"=>"已退回","shelved"=>"已搁置","superseded"=>"已换版",
            "due" when !Archived && !Historical && !ReadOnly=>"待你验收",_=>"未验收"});
        public string Caption=>Describe(false);
        internal string Describe(bool inPlan)
        {
            var owner=$"计划负责人 {Leader} · {Parts.Length} 项";
            if(!Active || Info==null)return owner+" · "+(Archived?"已归档":"历史版本")+" · "+Local(Time);
            var next=State switch {
                _ when Busy=>"有任务或回执待处理，请先回桌核对。",
                "passed" when ReadOnly=>"本桌只读，可在成员区点「结束计划」。",
                _ when ReadOnly=>"本桌只读，请先核对缺席成员。",
                _ when OutsideExecution=>"请回到执行模式查看成果。",
                "passed" when inPlan=>"请点下方「结束计划」归档，之后可派新任务。",
                "passed"=>"由你收尾 · 打开「查看成果」，再点「结束计划」。",
                "shelved"=>"由你继续验收，可通过或返修。",
                _=>"由你最终验收，可通过、搁置或返修。"};
            return owner+$" · 预算剩余 {Math.Max(0,Info.Total-Info.Used)} 次\n"+next;
        }
        public string Detail=>Goal+"\n计划负责人　"+Leader+"　·　"+Local(Time)+"\n\n"+string.Join("\n\n",Parts.Select(p=>p.Detail));
        public bool Current {get;init;}
        public bool Archived {get;init;}
        public string OpenLabel=>Archived?"回看成果":!Active || Busy || State=="passed"?"查看成果":"验收…";
        public Visibility CanReview=>ShowIf(!ReadOnly && !OutsideExecution && (Active || Archived) && State is "due" or "shelved" or "passed");
    }

    private async void RunPreviewClicked(object sender,RoutedEventArgs e)=>await Run(async()=>{
        var data=await Call("runPreview");
        Display("确认接收人、工作区和共享范围",data.GetProperty("detail").GetString()!,data.GetProperty("token").GetString());
        runConfirmation=true;
        ConfirmPlan.Content="确认并开始协调";
        ShowNextStep();
    });
    private async void TakeoverClicked(object sender,RoutedEventArgs e)=>await Change("takeover",
        "停止自动派发并由你接管？排队和未用授权将取消。已送出的任务仍须核对。");
    private async void CollectClicked(object sender,RoutedEventArgs e)=>await Run(async()=>{
        Reload(await Call("collect"));
        ShowCurrentOutcome();
    });
    private async void ManualCheckClicked(object sender,RoutedEventArgs e)
    {
        var row=doc.Rows.Single(r=>r.No==selected);
        var from=doc.Rows.Single(r=>r.No==row.Check);
        if(!Ask($"由你核验任务 {from.No} 的当前交付，并允许任务 {row.No} 使用它？不会自动派发。"))return;
        await Run(async()=>Reload(await request(new {op="round.coop.manualCheck",peer,stamp=doc.Stamp,
            no=row.No,source=from.No,input=from.Input,confirmed=true}),row.No));
    }
    private void OutcomeClicked(object sender,RoutedEventArgs e)=>ShowCurrentOutcome();
    internal void ShowCurrentOutcome(Outcome? expected=null)
    {
        if(doc.Outcome is not { } card || Editing || doc.Id!=card.Plan || !card.Matches(doc.Info) ||
            expected!=null && !card.SameVersion(expected)) {
            Note.Text="成果已换版或计划已变化，请核对最新进度。";return;
        }
        selected=null;ListSteps();DisplayOutcome(card);
    }
    private void DisplayOutcome(Outcome card)
    {
        Page(OutcomePage);
        var display=archiveOnly?card with {Archived=true}:
            card with {Current=true,Info=doc.Info,Busy=doc.Busy || doc.Info?.Live==true};
        OutcomeTitle.Text=display.Heading+"\n"+display.Describe(true);
        OutcomeDetail.Text=card.Detail;
        OutcomeDetail.ScrollToHome();
        Diff.Clear();
        Diff.Visibility=Visibility.Collapsed;
        CompareItem.ItemsSource=card.Parts.SelectMany(CommitChoice.For).ToArray();
        CompareArea.Visibility=ShowIf(CompareItem.Items.Count>0);
        CompareItem.SelectedIndex=0;
        OutcomeChoices.Visibility=ShowIf(!archiveOnly && card.State is "due" or "shelved" && !doc.Busy && doc.Info?.Live!=true);
        if(archiveOnly)return;
        ShelveOutcome.Visibility=ShowIf(card.State=="due");
        RepairItem.ItemsSource=card.Parts;
        RepairItem.SelectedIndex=-1;
        RepairNote.Clear();
    }
    private void CompareChanged(object sender,SelectionChangedEventArgs e)
    {
        if(Diff!=null){Diff.Clear();Diff.Visibility=Visibility.Collapsed;}
    }
    private async void CompareClicked(object sender,RoutedEventArgs e)=>await Run(async()=>{
        if(doc.Outcome is not { } card || CompareItem.SelectedItem is not CommitChoice item)return;
        Diff.Clear();
        Diff.Visibility=Visibility.Collapsed;
        var value=await request(new {op="round.coop.diff",peer,stamp=doc.Stamp,card=card.Stamp,
            archive=archiveOnly?card.Plan:null,version=card.Version,no=item.No,commit=item.Id,
            input=item.Input,cumulative=item.Id==null});
        if(!ReferenceEquals(CompareItem.SelectedItem,item) || !ReferenceEquals(doc.Outcome,card))return;
        Diff.Text=value.GetProperty("diff").GetString()??"";
        Diff.Visibility=Visibility.Visible;
        Diff.ScrollToHome();
        Diff.BringIntoView();
    });
    private async Task DecideOutcome(string action,string prompt)
    {
        if(archiveOnly || doc.Outcome is not { } outcome)return;
        var no=(RepairItem.SelectedItem as Part)?.No;
        if(action=="repair" && (no==null || string.IsNullOrWhiteSpace(RepairNote.Text))) {
            Note.Text="请选择返修项并填写意见。";return;
        }
        if(!Ask(prompt))return;
        await Run(async()=>{
            Reload(await request(new {op="round.coop.outcome",peer,stamp=doc.Stamp,version=outcome.Version,
                card=outcome.Stamp,action,no,feedback=action=="repair"?RepairNote.Text:null,confirmed=true}));
            if(action=="repair" && no.HasValue)SelectStep(no.Value);
            else ShowCurrentOutcome();
        });
    }
    private async void PassClicked(object sender,RoutedEventArgs e)=>await DecideOutcome("pass","通过当前版本的最终验收？不会合并 Git 或清理分支。");
    private async void ShelveClicked(object sender,RoutedEventArgs e)=>await DecideOutcome("shelve","暂时搁置本版成果？稍后可从看板或协作计划中继续核对。");
    private async void RepairClicked(object sender,RoutedEventArgs e)=>await DecideOutcome("repair",
        "退回所选任务并重新核对下游？保留历史与已用次数。再次派发时，执行人会收到本次返修意见。");
}
