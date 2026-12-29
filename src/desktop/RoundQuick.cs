using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;

namespace YuanTable;

// The execution composer owns a separate draft per table. A
// candidate from a plan or dependency never replaces a handwritten order.
public partial class RoundView
{
    internal record QuickPlan(int Number,string[] Seats,string Goal,string Reply,QuickItem[] Items,string To,string[] Reviewed);
    internal record QuickItem(string To,string Label,string Goal,string Scope,string Acceptance);
    internal record WakeRow(string Id,string To,string Label,string Goal,string Scope,string Acceptance,string Root,string Mode);
    private record Offer(string Id,string Title,string Summary,string Action,QuickItem? Item=null,WakeRow? Wake=null,
        int? Prior=null,string? Reviewer=null)
    {
        public Visibility ActionVisibility=>Action.Length==0?Visibility.Collapsed:Visibility.Visible;
    }
    private const string DefaultScope="仅在本次工作范围内按目标明确要求操作。未明确允许改动时只读，不提交、不对外发送。";
    private const string DefaultAcceptance="说明完成情况、验证结果与阻塞，列出涉及的文件。";
    private record OrderDraft(string Text,string[] Keys,string? JobId,string Scope,string Acceptance,
        int Policy,string Repo,int[] Sources);
    private readonly Dictionary<(string Desk,string Offer),OrderDraft> quickDrafts=new();
    private string? quickDesk,quickJob;
    private string[] quickKeys=[];
    private bool quickLoading,reviewingPlan;
    private bool IsQuickPreview {get;set;}
    private Offer? adopted;
    private Offer[] planOffers=[],wakeOffers=[];
    private bool showingWakes;
    private QuickPlan[] quickPlans=[];
    private WakeRow[] quickWakes=[];
    private bool QuickLocked=>adopted!=null;
    private static Visibility Shown(bool visible)=>visible?Visibility.Visible:Visibility.Collapsed;
    private string QuickName(string key)=>chosen.FirstOrDefault(s=>s.Key==key)?.Label??"缺席成员";
    private Execution? TargetJob=>quickKeys.Length==1?executions.FirstOrDefault(x=>x.Key==quickKeys[0]):null;
    private bool Steering=>!QuickLocked && quickJob!=null;
    // New work needs the plan's identity and revision. A linked wake and an
    // instruction to a running task have their own addressing and checks.
    private bool OrderNeedsPlan=>planSummary!=null && !Steering &&
        !(adopted?.Wake!=null && planSummary is {Stage:"active",Live:false});
    private bool Planning=>quickKeys.Length!=1;
    private string quickGoal="",addressError="";

    // Only a contiguous leading list identifies recipients. Never search the
    // body, quoted material, plan text or a returned dependency for addresses.
    internal static (string[] Keys,string Goal,string Error) Address(string input,IReadOnlyList<Session> seats)
    {
        string rest=input.TrimStart();
        List<string> keys=[];
        static bool Separator(char c)=>char.IsWhiteSpace(c) || c is ',' or '，' or '：' or ':' or '、';
        while(rest.StartsWith('@') || rest.StartsWith('＠')) {
            rest=rest[1..];
            var matches=seats.Where((seat,i)=>{
                var label=seat.Label;
                bool Match(string token)=>rest.StartsWith(token,StringComparison.OrdinalIgnoreCase) &&
                    (rest.Length==token.Length || Separator(rest[token.Length]));
                return !string.IsNullOrWhiteSpace(label) && Match(label) || Match((i+1).ToString()) || Match((i+1).ToString("00"));
            }).ToArray();
            if(matches.Length!=1) return ([],"","请在开头输入 @席号 加空格，或点本桌设置中的「@ 选席」。");
            var key=matches[0].Key;
            if(keys.Contains(key)) return ([],"","同一席位只能指定一次。");
            keys.Add(key);
            int length=char.IsAsciiDigit(rest[0])?rest.TakeWhile(char.IsAsciiDigit).Count():matches[0].Label!.Length;
            while(length<rest.Length && Separator(rest[length])) length++;
            rest=rest[length..];
        }
        return (keys.ToArray(),rest.TrimEnd(),"");
    }

    private string AddressedText(string[] keys,string text)=>string.Concat(keys.Select(k=>"@"+QuickName(k)+" "))+text;
    private int[] QuickReferencesSelected()=>QuickSources.SelectedItems.Cast<RoundWorkPanel.Source>().Select(p=>p.Number).Order().ToArray();

    private void RememberQuick()
    {
        if(quickDesk==null || quickDesk!=peer || quickLoading) return;
        var key=(quickDesk,adopted?.Id??"");
        // Convert typed numeric labels to their stable seat names on reorder.
        var text=!QuickLocked && addressError.Length==0 && quickKeys.Length>0?AddressedText(quickKeys,quickGoal):QuickInput.Text;
        quickDrafts[key]=new(text,quickKeys,quickJob,QuickScope.Text,QuickAcceptance.Text,
            QuickPolicy.SelectedIndex,QuickRepo.Text,QuickReferencesSelected());
    }

    private Action KeepQuickDraft()
    {
        RememberQuick();
        var key=(quickDesk!,adopted?.Id??"");
        var saved=quickDrafts[key];
        return ()=>{
            // A different task may have been typed while this one was waiting.
            bool onScreen=quickDesk==key.Item1 && (adopted?.Id??"")==key.Item2;
            if(onScreen) RememberQuick();
            if(!quickDrafts.TryGetValue(key,out var now) || !saved.Keys.SequenceEqual(now.Keys) ||
               !saved.Sources.SequenceEqual(now.Sources) || saved!=(now with {Keys=saved.Keys,Sources=saved.Sources})) return;
            quickDrafts.Remove(key);
            if(onScreen) LoadQuick(null);
        };
    }

    private void LoadQuick(Offer? source)
    {
        adopted=source;
        ScopeReset.Visibility=Visibility.Collapsed;
        var saved=quickDesk==null?null:quickDrafts.GetValueOrDefault((quickDesk,source?.Id??""));
        var wake=source?.Wake;
        var item=source?.Item;
        quickLoading=true;
        try {
            QuickReview.IsChecked=false;
            QuickInput.IsReadOnly=wake!=null;
            QuickInput.MaxLength=wake!=null?0:1200;
            QuickInput.Text=saved?.Text??wake?.Goal??item?.Goal??"";
            QuickScope.Text=saved?.Scope??wake?.Scope??item?.Scope??DefaultScope;
            QuickAcceptance.Text=saved?.Acceptance??wake?.Acceptance??item?.Acceptance??DefaultAcceptance;
            QuickPolicy.SelectedIndex=wake==null?saved?.Policy??0:wake.Mode=="strict"?2:1;
            QuickRepo.Text=wake?.Root??saved?.Repo??"";
            QuickPolicy.IsEnabled=wake==null;
            QuickRepo.IsReadOnly=wake!=null;
            QuickRepoSection.Visibility=Shown(QuickPolicy.SelectedIndex>0);
            QuickSources.UnselectAll();
            if(saved!=null) SelectReferences(saved.Sources);
            quickKeys=saved?.Keys??[];
            quickJob=saved?.JobId;
            ReadAddress();
        } finally {quickLoading=false;}
        QuickDrawer.Visibility=Visibility.Collapsed;
        QuickButtons(!busy && client!=null);
    }

    private void SelectReferences(int[] selection)
    {
        foreach(var source in QuickSources.Items.Cast<RoundWorkPanel.Source>())
            if(selection.Contains(source.Number)) QuickSources.SelectedItems.Add(source);
    }

    private void RefreshQuick(State state)
    {
        bool changed=quickDesk!=peer || !state.Selected.Select(s=>s.Key).SequenceEqual(quickRoster);
        if(changed) {
            quickDesk=peer;
            quickRoster=state.Selected.Select(s=>s.Key).ToArray();
        }
        var sources=state.Posts.Where(p=>!p.Withdrawn && !p.Private).Reverse()
            .Select(p=>new RoundWorkPanel.Source(p.Number,p.Author,p.Kind=="decision"?"用户决定":p.Speaker,p.Text)).ToArray();
        if(changed || !QuickSources.Items.Cast<RoundWorkPanel.Source>().SequenceEqual(sources)) {
            int[] selected=changed?[]:QuickReferencesSelected();
            quickLoading=true;
            try {
                QuickSources.ItemsSource=sources;
                SelectReferences(selected);
            } finally {quickLoading=false;}
        }
        quickPlans=state.Plans??[];
        quickWakes=state.Wakes??[];
        if(changed) LoadQuick(null);
        UpdateOffers();
    }
    private string[] quickRoster=[];

    private IEnumerable<Offer> Plans()
    {
        foreach(var plan in quickPlans.OrderByDescending(p=>p.Number)) {
            var next=plan.Seats.FirstOrDefault(s=>!plan.Reviewed.Contains(s));
            yield return new("plan-"+plan.Number,$"#{plan.Number}  {QuickName(plan.To)} 提议 · {plan.Goal}",
                plan.Reply, next==null?"":"请 "+QuickName(next)+" 复核…",Prior:plan.Number,Reviewer:next);
            foreach(var entry in plan.Items)
                yield return new($"item-{plan.Number}-{entry.To}",entry.Label+" · "+entry.Goal,
                    "建议范围　"+entry.Scope+"\n验收　"+entry.Acceptance,"拟定任务",Item:entry);
        }
    }
    private void UpdateOffers()
    {
        var proposed=planSummary==null?Plans().ToArray():Array.Empty<Offer>();
        var pending=quickWakes.Select(w=>new Offer("wake-"+w.Id,w.Id+" · "+w.Label,
            w.Goal+"\n"+w.Root,"核对唤醒",Wake:w)).ToArray();
        bool changed=!proposed.SequenceEqual(planOffers) || !pending.SequenceEqual(wakeOffers);
        planOffers=proposed;wakeOffers=pending;
        QuickPlans.Content="分工建议 "+quickPlans.Length;
        QuickWakes.Content="待唤醒 "+quickWakes.Length;
        QuickPlans.Visibility=Shown(planOffers.Length>0);
        QuickWakes.Visibility=Shown(wakeOffers.Length>0);
        if(changed && QuickOffers.Visibility==Visibility.Visible) {
            QuickOffers.ItemsSource=showingWakes?wakeOffers:planOffers;
            if(!showingWakes && planOffers.Length==0) QuickDrawer.Visibility=Visibility.Collapsed;
        }
    }

    private void ReadAddress()
    {
        var before=quickKeys;
        if(adopted is { } offer) {
            quickKeys=[offer.Wake?.To??offer.Item!.To];
            quickGoal=QuickInput.Text.Trim();
            addressError="";
        } else {
            (quickKeys,quickGoal,addressError)=Address(QuickInput.Text,chosen);
        }
        if(!before.SequenceEqual(quickKeys)) {
            quickJob=QuickLocked?null:TargetJob?.Id;
            if(!quickLoading) {
                // Scope, referenced material and repo must not silently move
                // from one recipient to another while the address is edited.
                if(QuickReview.IsChecked==true || QuickPolicy.SelectedIndex>0 || QuickRepo.Text.Length>0 ||
                    QuickScope.Text!=DefaultScope || QuickAcceptance.Text!=DefaultAcceptance || QuickSources.SelectedItems.Count>0)
                    ScopeReset.Visibility=Visibility.Visible;
                QuickReview.IsChecked=false;
                QuickPolicy.SelectedIndex=0;
                QuickRepo.Clear();
                QuickScope.Text=DefaultScope;
                QuickAcceptance.Text=DefaultAcceptance;
                QuickSources.UnselectAll();
            }
        }
    }

    private void QuickInputChanged(object sender,TextChangedEventArgs e)
    {
        if(!IsInitialized || quickLoading) return;
        if(!QuickLocked && peer!=null) recoveredQuick.Remove(peer);
        ReadAddress();
        QuickButtons(!busy && client!=null);
    }
    private void QuickSeatClicked(object sender,RoutedEventArgs e)
    {
        if(sender is Button {Tag:string key}) ChooseExecutionSeat(key);
    }
    private void ChooseExecutionSeat(string key)
    {
        if(mode!="execute" || !chosen.Any(s=>s.Key==key)) return;
        if(channel!=Channel.Task) { AddressChannel(key);return; }
        if(!CanCompose) return;
        if(OrderNeedsPlan) { Status.Text="请在「协作计划」里选人，调整在途任务请用「指令」。";return; }
        if(QuickLocked) {Status.Text="请先返回原指令，再选择其他席位。";return;}
        var keys=quickKeys.ToList();
        if(!keys.Remove(key)) keys.Add(key);
        QuickInput.Text=AddressedText(keys.ToArray(),addressError.Length==0?quickGoal:QuickInput.Text.TrimStart('@','＠'));
        QuickInput.CaretIndex=QuickInput.Text.Length;
        QuickInput.Focus();
    }
    private void QuickSourcesChanged(object sender,SelectionChangedEventArgs e)
    {
        if(!IsInitialized || quickLoading) return;
        if(QuickSources.SelectedItems.Count>8) {
            foreach(var added in e.AddedItems) QuickSources.SelectedItems.Remove(added);
            Status.Text="最多附上 8 条公开原话。";
        }
        QuickButtons(!busy && client!=null);
    }
    private void QuickPolicyChanged(object sender,SelectionChangedEventArgs e)
    {
        if(!IsInitialized || quickLoading) return;
        QuickRepoSection.Visibility=Shown(QuickPolicy.SelectedIndex>0);
        if(QuickPolicy.SelectedIndex<=0) QuickRepo.Clear();
        QuickButtons(!busy && client!=null);
    }
    private bool CanCompose=>peer!=null && mode=="execute" && !readOnly && edit==null && Body.IsEnabled &&
        ExecuteBar.Visibility==Visibility.Visible && !busy && client!=null;
    private string ProblemForOrder()
    {
        if(OrderNeedsPlan) return planSummary?.Result=="passed"?"已通过最终验收，请先结束计划。":
            "本桌已有计划，请在「协作计划」里继续。";
        if(!QuickLocked && peer!=null && recoveredQuick.Contains(peer))
            return "已恢复旧文字，目标或原任务已变。请编辑指令并重新指定席位。";
        if(addressError.Length!=0) return addressError;
        if(dispatchPaused && !Steering) return "本桌派发已暂停。需要转向请切到指令。";
        if(adopted!=null && !(adopted.Wake!=null?wakeOffers:planOffers).Contains(adopted))
            return "该建议或唤醒已失效，请返回原指令。";
        if(quickKeys.Any(key=>!chosen.Any(s=>s.Key==key && s.Problem==null)))
            return "席位不在本桌，请重新指定。";
        if(Planning && Parallel) return "分工需等本桌执行和回执核对完成。仍可 @一席 单独下令。";
        if(waiting.Any(w=>quickKeys.Contains(w.Key))) return "该席已有任务排队，可先给其他席位下令。";
        var job=TargetJob;
        if(job?.Id!=quickJob) return QuickLocked?"目标席位忙碌或待核对，请先查看本桌设置中的进度。":"原任务已变化，请移除该席后重新选择。";
        if(job==null) return "";
        if(!job.Active || job.Stopping) return "请先核对原任务的回执。";
        if(!job.CanSteer) return "本席暂不能接收新指令，请在原窗口核对。";
        if(quickGoal.Length>750 || quickGoal.IndexOfAny(['\n','\r'])>=0) return "转向指令限单行 750 字。";
        return "";
    }

    private void QuickButtons(bool enabled)
    {
        if(mode!="execute" || peer==null || edit!=null || ExecuteBar.Visibility!=Visibility.Visible) {
            QuickDrawer.Visibility=Visibility.Collapsed;
            return;
        }
        var issue=ProblemForOrder();
        var name=Planning?null:QuickName(quickKeys[0]);
        bool wake=adopted?.Wake!=null;
        bool usePlan=OrderNeedsPlan;
        QuickPlaceholder.Visibility=Shown(QuickInput.Text.Length==0);
        QuickPlaceholder.Text=usePlan?"已有任务要调整，可切到「指令」。":"@一席 派单项任务，或输入总目标先协商分工";
        QuickClear.Content=QuickLocked?"返回原指令":"清空";
        QuickClear.Visibility=Shown(!usePlan || QuickLocked);
        QuickInput.IsReadOnly=wake || readOnly || usePlan;
        QuickPlanLink.Visibility=Shown(usePlan);
        QuickPlanLink.IsEnabled=usePlan && enabled && !readOnly && Review.Visibility!=Visibility.Visible;
        QuickPreview.Visibility=Shown(!usePlan);
        QuickPreview.IsEnabled=enabled && CanCompose && issue.Length==0 && quickGoal.Length>0;
        QuickPreview.Content=Steering?"预览转向":Planning?"预览分工":wake?"预览唤醒":"预览任务";
        QuickOptions.Visibility=Shown(!Steering && !usePlan);
        QuickSettings.IsEnabled=!readOnly;
        QuickTaskOptions.Visibility=Shown(!Planning && !Steering);
        QuickReferences.Visibility=Shown(!Steering && !wake);
        var count=QuickSources.SelectedItems.Count;
        QuickOptions.Content=(Planning?"引用原话":"任务设置")+(count>0?$" · {count}":"");
        QuickOptions.ToolTip=Planning?"附上本桌公开原话或决定":"范围、验收条件、协作编辑、圆桌审批与引用";
        var people=quickKeys.Length==0?chosen.Select(s=>s.Key):quickKeys;
        QuickHint.Text=issue.Length>0?issue:Steering?$"方向调整　·　{name} #{TargetJob?.InputNumber}":
            Planning?"协商分工　·　"+string.Join(" → ",people.Select(QuickName))+(quickKeys.Length==0?"（全桌）":""):
            (wake?"待唤醒　·　":QuickLocked?"分工建议　·　":"仅发给　")+name;
        QuickHint.ToolTip=QuickHint.Text;
        var policy=QuickPolicy.SelectedIndex switch { 2=>"严格协作",1=>"常规协作",_=>"协作编辑关" };
        QuickNote.Text=usePlan && QuickInput.Text.Length>0?"已保留原文字，未派发。":
            issue.Length>0?"":Steering?"下个可用钩子传递，不能撤回已执行操作。":
            Planning?$"先请 {QuickName(people.First())} 拟方案，派发另行确认。":policy+"　·　"+(QuickReview.IsChecked==true?"圆桌审批开":"圆桌审批关");
        QuickNote.ToolTip=QuickNote.Text;
        if(QuickSettings.Visibility==Visibility.Visible) {
            if(Steering || usePlan) QuickDrawer.Visibility=Visibility.Collapsed;
            QuickHeading.Text=Planning?"附给分工提案的材料":$"{name} · 本次任务";
        }
    }

    private void QuickClearClicked(object sender,RoutedEventArgs e)
    {
        if(quickDesk==null) return;
        if(QuickLocked) RememberQuick();
        else quickDrafts.Remove((quickDesk,""));
        LoadQuick(null);
        QuickInput.Focus();
    }
    private void QuickCloseClicked(object sender,RoutedEventArgs e)
    {
        ScopeReset.Visibility=Visibility.Collapsed;
        QuickDrawer.Visibility=Visibility.Collapsed;
        QuickInput.Focus();
    }
    private void QuickOptionsClicked(object sender,RoutedEventArgs e)
    {
        if(QuickDrawer.Visibility==Visibility.Visible && QuickSettings.Visibility==Visibility.Visible) {
            QuickCloseClicked(sender,e);return;
        }
        ShowOptions();
    }
    private void ShowOptions()
    {
        ScopeReset.Visibility=Visibility.Collapsed;
        QuickDrawer.Visibility=QuickSettings.Visibility=Visibility.Visible;
        QuickOffers.Visibility=Visibility.Collapsed;
        QuickScroll.ScrollToTop();
        QuickButtons(!busy && client!=null);
    }
    private void QuickInboxClicked(object sender,RoutedEventArgs e)
    {
        showingWakes=sender==QuickWakes;
        QuickHeading.Text=showingWakes?"请求或交付已到 · 每次只唤醒一席":"分工建议 · 先核对，再逐席派发";
        QuickDrawer.Visibility=QuickOffers.Visibility=Visibility.Visible;
        QuickSettings.Visibility=Visibility.Collapsed;
        QuickOffers.ItemsSource=showingWakes?wakeOffers:planOffers;
        QuickScroll.ScrollToTop();
    }
    private void QuickAdoptClicked(object sender,RoutedEventArgs e)
    {
        if(!CanCompose || sender is not Button {Tag:Offer row} || !(showingWakes?wakeOffers:planOffers).Contains(row)) return;
        if(row.Prior is int prior && row.Reviewer is string to) {
            if(Parallel) { Status.Text="请先结束执行并核对回执，再复核分工。";return; }
            _=Run(async()=>{
                await PreviewWork(new {kind="plan",prior,to});
                reviewingPlan=IsQuickPreview=true;
            });
        } else if(row.Wake!=null || row.Item!=null) {
            RememberQuick();
            LoadQuick(row);
            ShowOptions();
        }
    }

    private void QuickKeyDown(object sender,KeyEventArgs e)
    {
        if(e.Handled || EditorComposing(QuickInput,e)) return;
        if(e.Key==Key.Enter && Keyboard.Modifiers==ModifierKeys.Control) {
            e.Handled=true;
            if(!e.IsRepeat && QuickPreview.IsEnabled) QuickPreviewClicked(sender,e);
        }
    }
    private async void QuickPreviewClicked(object sender,RoutedEventArgs e)
    {
        if(!CanCompose || !QuickPreview.IsEnabled || quickGoal.Length==0 || ProblemForOrder().Length>0) return;
        await Run(async()=>{
            QuickResetReview();
            var sources=QuickReferencesSelected();
            if(Steering) {
                await PreviewDirective(quickGoal,[],TargetJob!,true);
            } else if(Planning) {
                string[] seats=quickKeys.Length==0?chosen.Select(s=>s.Key).ToArray():quickKeys;
                await PreviewWork(new {kind="plan",to=seats[0],seats,goal=quickGoal,sources});
            } else {
                string? policy=QuickPolicy.SelectedIndex switch {1=>"normal",2=>"strict",_=>null};
                var repo=policy==null || string.IsNullOrWhiteSpace(QuickRepo.Text)?null:QuickRepo.Text;
                if(repo!=null && (!RoundWorkPanel.LocalPath(repo) || repo!=repo.Trim()))
                    throw new InvalidOperationException("请填写本机 Git 仓库的完整路径，或留空沿用原会话目录。");
                var work=new Dictionary<string,object> {
                    ["kind"]="task", ["to"]=quickKeys.Single(), ["goal"]=quickGoal,
                    ["scope"]=QuickScope.Text.Trim(), ["acceptance"]=QuickAcceptance.Text.Trim()
                };
                if(adopted?.Wake is { } w) work["wakeId"]=w.Id;
                else if(sources.Length!=0) work["sources"]=sources;
                await PreviewWork(work,policy,repo,QuickReview.IsChecked==true,adopted?.Item!=null);
            }
            IsQuickPreview=true;
        });
    }

    private void QuickResetReview()=>reviewingPlan=IsQuickPreview=false;
    private void QuickSent(string kind)
    {
        if(IsQuickPreview && !(kind=="plan" && reviewingPlan) && quickDesk!=null) {
            quickDrafts.Remove((quickDesk,adopted?.Id??""));
            LoadQuick(null);
        }
        QuickResetReview();
    }
}
