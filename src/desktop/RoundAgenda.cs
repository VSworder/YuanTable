using System.Text;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;

namespace YuanTable;

public partial class RoundView
{
    private record Paused(string[] Order,bool Close,bool PauseEach,bool Auto=false);
    private record AgainScope(string[] Order,string Mode,int Through,bool AutoLead=false);
    // Older tables only store the fixed ten-minute deadline.
    private record Budget(int Id,int Used,int Limit,int PerSeat,long? Deadline,Dictionary<string,int> Counts,
        Paused? Paused,string? History,bool Ended,int RoundMinutes=10,AgainScope? Again=null,bool Chat=false);
    private static readonly int[] RoundMinuteChoices=[10,30,60,0];
    private int SelectedRoundMinutes=>RoundLimit.SelectedIndex<0
        ?throw new InvalidOperationException("请选择整轮时限。"):RoundMinuteChoices[RoundLimit.SelectedIndex];
    private static readonly string[] HistoryModes=["all","recent","closing","current","focused","selected"];
    private Budget? budget;
    private bool canPause,pausing;
    private bool Automatic=>AutoOrder.IsChecked==true;
    private const int AutoSafetyCalls=30,AutoSafetyMinutes=60;
    private bool defaultLimits;
    private string? autoPreviewToken,extensionPreviewToken;
    private bool AutoScopeConflict=>Automatic && History.SelectedIndex==Array.IndexOf(HistoryModes,"selected");
    private readonly List<int> quotes=new();

    // Only restore an unconfirmed form. A changed budget or mode invalidates it.
    internal record AgendaDraft(string Mode,int? Id,int? Used,bool? Ended,bool Resume,bool Dynamic,bool Auto,
        string Limit,string SeatLimit,int TimeIndex,int History,bool Close,string[]? Order,string Raw,string[] Roster,
        bool DefaultLimits=false);
    private string[] DefaultKeys()=> (Automatic || mode=="chat"?chosen.AsEnumerable():chosen.Append(chosen[0]))
        .Select(s=>s.Key).ToArray();
    private bool UsesDefaultOrder()
    {
        if(Automatic || Continue.IsChecked==true || chosen.Count<2) return false;
        try { return OrderKeys().SequenceEqual(DefaultKeys()) && Closing.IsChecked==(mode!="chat"); }
        catch(InvalidOperationException) {return false;}
    }
    private AgendaDraft CaptureAgenda()
    {
        string[]? order=null;
        try { if(!UsesDefaultOrder()) order=OrderKeys(); }
        catch(InvalidOperationException) {order=[];}
        return new(mode,budget?.Id,budget?.Used,budget?.Ended,Continue.IsChecked==true,PauseEach.IsChecked==true,Automatic,
            TotalLimit.Text,SeatLimit.Text,RoundLimit.SelectedIndex,History.SelectedIndex,Closing.IsChecked==true,order,Sequence.Text,
            chosen.Select(s=>s.Key).ToArray(),defaultLimits);
    }
    private bool RestoreAgenda(AgendaDraft draft)
    {
        if(draft.Mode!=mode || draft.Id!=budget?.Id || draft.Used!=budget?.Used || draft.Ended!=budget?.Ended ||
           draft.Roster==null || !draft.Roster.Order().SequenceEqual(chosen.Select(s=>s.Key).Order()) ||
           draft.History<0 || draft.History>=HistoryModes.Length || draft.TimeIndex<0 || draft.TimeIndex>=RoundMinuteChoices.Length ||
           draft.Order?.Any(k=>!draft.Roster.Contains(k))==true || draft.Resume && (budget==null || budget.Ended))
            return false;
        defaultLimits=false;
        (draft.Auto?AutoOrder:draft.Dynamic?PauseEach:FixedOrder).IsChecked=true;
        ConfigureLimits(draft.Resume);
        if(!draft.Resume) {
            TotalLimit.Text=draft.Limit;
            SeatLimit.Text=draft.SeatLimit;
            RoundLimit.SelectedIndex=draft.TimeIndex;
        }
        History.SelectedIndex=draft.History;
        defaultLimits=!draft.Resume && draft.DefaultLimits;
        if(draft.Order==null) DefaultOrder();
        else if(draft.Order.Length>0) SetOrder(draft.Order,draft.Close);
        else {
            Sequence.Text=draft.Roster.SequenceEqual(chosen.Select(s=>s.Key))?draft.Raw:"";
            Closing.IsChecked=!Automatic && draft.Close;
            SequenceChanged(Sequence,null!);
        }
        return true;
    }

    private string[] OrderKeys(bool checkRoster=true)
    {
        var parts=Sequence.Text.Split([' ', ',', '，','→','\t'],StringSplitOptions.RemoveEmptyEntries);
        if(parts.Length==0) throw new InvalidOperationException(Automatic?"请在成员列表选择至少两位参与者。":"请指定至少一个发言席号。");
        var keys=parts.Select(value=>{
            if(!int.TryParse(value,out int i) || i<1 || i>chosen.Count)
                throw new InvalidOperationException($"请用空格分隔席号，范围 1 到 {chosen.Count}。");
            return chosen[i-1].Key;
        }).ToArray();
        if(checkRoster && Automatic && (keys.Length<2 || keys.Distinct().Count()!=keys.Length))
            throw new InvalidOperationException("自动接话至少选两席，席号不能重复。单席请用点名。");
        return keys;
    }
    private void SequenceChanged(object sender,TextChangedEventArgs e)
    {
        if(peer==null || !IsInitialized) return;
        try {
            var keys=OrderKeys();
            var labels=keys.Select(k=>chosen.First(s=>s.Key==k).Label);
            Sub.Text=Automatic?"自动接话　·　"+(keys.Length==chosen.Count?"全桌参与":$"已选 {keys.Length} 席"):
                PauseEach.IsChecked==true?"本次只发给　"+labels.First():
                $"共 {keys.Length} 次　"+string.Join("  →  ",labels);
        } catch(InvalidOperationException ex) {Sub.Text=ex.Message;}
        Buttons();
    }
    private void ModeChanged(object sender,RoutedEventArgs e)
    {
        if(!IsInitialized) return;
        SequenceLabel.Text=Automatic?"参与名单":"依次发言";
        SequenceHint.Text=Automatic?"在成员列表选择参与者":"用空格分隔席号，如 1 3 1";
        Sequence.ToolTip=Automatic?"至少两席，圆桌从参与者中选择开场和接话成员。":
            "填席号，用空格分开。例 1 3 1 表示跳过第二席，让第一席再回应。";
        Closing.Visibility=Shown(!Automatic);
        ModeNote.Text=Automatic?"圆桌选人，讨论收敛时停下":sender==PauseEach?"每次只发一席，答完再选":"按设定顺序转发";
        // Do not replace custom limits, legacy drafts or an existing approval
        // just because the user changes speaking strategy.
        if(defaultLimits && Continue.IsChecked!=true) ConfigureLimits(false);
        if(Automatic) {
            Closing.IsChecked=false;
            // Collapse repeated turns without widening a hand-picked sharing scope.
            try { SetOrder(OrderKeys(false).Distinct(),false); }
            catch(InvalidOperationException ex) { Sub.Text=ex.Message; Buttons(); }
            return;
        }
        SequenceChanged(Sequence,null!);
    }
    private void SetOrder(IEnumerable<string> keys,bool close)
    {
        Sequence.Text=string.Join(" ",keys.Select(k=>chosen.FindIndex(s=>s.Key==k)+1));
        Closing.IsChecked=!Automatic && close;
        SequenceChanged(Sequence,null!);
    }
    private void ConfigureLimits(bool resume)
    {
        ResetLimits.IsEnabled=!resume;
        Continue.IsChecked=TotalLimit.IsReadOnly=SeatLimit.IsReadOnly=resume;
        TotalLimit.Text=(resume?budget!.Limit:Automatic?AutoSafetyCalls:chosen.Count+1).ToString();
        SeatLimit.Text=(resume?budget!.PerSeat:Automatic?AutoSafetyCalls:2).ToString();
        RoundLimit.IsEnabled=!resume;
        RoundLimit.SelectedIndex=Array.IndexOf(RoundMinuteChoices,resume?budget!.RoundMinutes:Automatic?AutoSafetyMinutes:10);
        defaultLimits=!resume;
    }
    private void ResetLimitsClicked(object sender,RoutedEventArgs e)
    {
        if(Continue.IsChecked==true || !Agenda.IsEnabled || !Body.IsEnabled || pending) return;
        CancelHold();
        ConfigureLimits(false);
        Buttons();
    }
    private void ConfigureAgenda(bool resume,bool keepMode=false)
    {
        if(peer==null || chosen.Count<2) return;
        if(CurrentChat && budget!.Paused==null) resume=true;
        var previous=keepMode && !resume?CaptureAgenda():null;
        if(!resume && !keepMode) AutoOrder.IsChecked=true;
        ConfigureLimits(resume);
        if(previous!=null && previous.History>=0) {
            // A new topic still needs its own confirmation. Preserve the user's
            // limits and the narrower history filter instead of widening it.
            TotalLimit.Text=previous.Limit;
            SeatLimit.Text=previous.SeatLimit;
            RoundLimit.SelectedIndex=previous.TimeIndex;
            History.SelectedIndex=previous.History;
            defaultLimits=previous.DefaultLimits;
        } else RestoreHistory(resume);
        if(resume && budget?.Paused is { } paused) {
            (paused.Auto?AutoOrder:paused.PauseEach?PauseEach:FixedOrder).IsChecked=true;
            SetOrder(paused.Order,paused.Close);
        } else if(resume && CurrentChat && budget!.Again is { Mode:"chat" } prior) {
            AutoOrder.IsChecked=true;
            SetOrder(prior.Order,false);
        } else {
            if(!keepMode || previous?.Order==null) DefaultOrder();
            else SequenceChanged(Sequence,null!);
        }
        UpdateBudget();
        Buttons();
    }
    private void RestoreHistory(bool resume)
    {
        var history=resume?budget?.History??"current":mode=="chat"?"focused":"all";
        History.SelectedIndex=Array.IndexOf(HistoryModes,history);
        if(History.SelectedIndex<0) throw new InvalidOperationException("无法识别已保存的补收范围，请重新选择。");
    }
    private static string RoundEnd(Budget current)
    {
        if(current.RoundMinutes==0) return "不限整轮";
        if(current.Deadline is not long deadline) return "未核实时限";
        var local=DateTimeOffset.FromUnixTimeMilliseconds(deadline).LocalDateTime;
        return local.ToString(local.Date==DateTime.Today?"HH:mm:ss":"MM-dd HH:mm:ss")+" 截止";
    }
    private void UpdateBudget()
    {
        BudgetRow.Visibility=Shown(budget!=null);
        bool spent=budget?.Again!=null && budget.Used>=budget.Limit;
        Continue.IsEnabled=budget is {Ended:false} && (!spent || CurrentChat);
        BudgetInfo.Text=budget==null?"点名只问一席，跳过不消耗次数。":
            $"第 #{budget.Id} 题　已用 {budget.Used}/{budget.Limit} 次　剩余 {budget.Limit-budget.Used} 次　"+
            (activeDiscussionCard!=null?"等待处理问题，讨论计时暂停":RoundEnd(budget));
        BudgetInfo.ToolTip=budget==null?null:string.Join("\n",chosen.Select(s=>
            $"{s.Label}　{budget.Counts.GetValueOrDefault(s.Key)}/{budget.PerSeat} 次"));
        Continue.ToolTip=spent?"本轮次数已用完。原轮未过期时，清空输入和引用可预览「再聊」。":
            "沿用剩余次数与原时限。取消勾选后可在「高级设置」调整次数和时限，发起新一轮。";
    }
    // This shortcut belongs to the last verified automatic run, even after a
    // reopen. It never uses the new-round editor or silently sends its draft.
    private bool CanContinueAuto=>peer!=null && !readOnly && !Active && !pending && activeDiscussionCard==null && mode!="execute" &&
        budget is { Ended:false,Paused:null,Again:{ } again } && again.Mode==mode && again.Through==Feed.Items.Count &&
        (budget.RoundMinutes==0 || budget.Deadline>DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()) &&
        Draft.Text.Length==0 && quotes.Count==0;
    // Natural continuation still requires a fresh preview. Keep the original
    // deadline and do not raise an explicit per-seat limit behind the scenes.
    private bool NaturalAgain=>budget is {Again.AutoLead:true} b && b.PerSeat>=b.Limit;
    private int AgainAllowance=>!NaturalAgain?2:
        Math.Min(AutoSafetyCalls,budget!.Limit>budget.Used?budget.Limit-budget.Used:budget.Limit);
    private void SetCustomCount(bool custom)
    {
        AgainCount.Visibility=Shown(custom);
        AgainCustom.Content=custom?"取消":"自定";
        Again.Content=custom?"预览续聊":NaturalAgain?"继续讨论":"再聊 2 次";
        if(!custom) AgainCount.Text="2";
        else { AgainCount.Focus(); AgainCount.SelectAll(); }
    }
    private void AgainCustomClicked(object sender,RoutedEventArgs e)=>SetCustomCount(AgainCount.Visibility!=Visibility.Visible);
    private async void AgainClicked(object sender,RoutedEventArgs e)=>await Run(()=>PreviewAgain(null));
    private async Task PreviewAgain(ChatPart[]? chat)
    {
        if(!CanContinueAuto || budget==null)
            throw new InvalidOperationException("原轮已变化或超过时限，请核对本桌状态。未发起续聊。");
        int count=AgainAllowance;
        if(AgainCount.Visibility==Visibility.Visible && (!int.TryParse(AgainCount.Text,out count) || count<1))
            throw new InvalidOperationException("请填写这次要再聊的次数，至少 1 次。");
        var data=await client!.SendAsync(new {op="round.preview",peer,strategy="auto",extend=count,
            continueId=budget.Id,expectedUsed=budget.Used,chat});
        PrepareDiscussion(data,count,false);
    }
    private void ContinueClicked(object sender,RoutedEventArgs e)
    {
        bool resume=Continue.IsChecked==true;
        if(resume && budget?.Paused!=null) ConfigureAgenda(true);
        else if(!resume && budget?.Paused!=null) ConfigureAgenda(false,true);
        else {
            ConfigureLimits(resume);
            RestoreHistory(resume);
            Buttons();
        }
    }
    private void ResetClicked(object sender,RoutedEventArgs e)
    {
        if(Continue.IsChecked==true && budget?.Paused is { Order.Length:>0 } paused && paused.Auto==Automatic)
            SetOrder(paused.Order,paused.Close);
        else DefaultOrder();
    }
    private void DefaultOrder()
    {
        SetOrder(DefaultKeys(),!Automatic && mode!="chat");
    }
    private void CallSeatClicked(object sender,RoutedEventArgs e)
    {
        PauseEach.IsChecked=true;
        SetOrder([(string)((Button)sender).Tag],false);
        Draft.Focus();
    }
    private void SkipSeatClicked(object sender,RoutedEventArgs e)
    {
        try {
            var original=OrderKeys();
            var keys=original.Where(k=>k!=(string)((Button)sender).Tag).ToArray();
            if(Automatic && keys.Length<2) throw new InvalidOperationException("自动接话至少保留两席。只问一席请用点名。");
            if(keys.Length==0) throw new InvalidOperationException("至少保留一位发言者。");
            var order=keys.Where((k,i)=>i==0 || k!=keys[i-1]).ToArray();
            SetOrder(order,Closing.IsChecked==true && order[^1]==original[^1] &&
                (order.Length>1 || Continue.IsChecked==true));
        } catch(InvalidOperationException ex) { Status.Text=ex.Message; }
    }
    private void QuoteClicked(object sender,RoutedEventArgs e)
    {
        if(readOnly || busy || edit!=null || mode=="execute") return;
        int number=(int)((Button)sender).Tag;
        CancelHold();
        if(!quotes.Remove(number)) {
            if(quotes.Count>=8) { Status.Text="最多选 8 条原话，再点同一条可取消。"; return; }
            quotes.Add(number);
        }
        UpdateQuote();
        Buttons();
        Draft.Focus();
    }
    private void ClearQuoteClicked(object sender,RoutedEventArgs e)
    {
        CancelHold();
        quotes.Clear();
        UpdateQuote();
        Buttons();
    }
    private void UpdateQuote()
    {
        var selected=Feed.Items.Cast<Post>().Where(p=>quotes.Contains(p.Number) && !p.Withdrawn && !p.Private).ToArray();
        quotes.RemoveAll(n=>!selected.Any(p=>p.Number==n));
        QuoteBar.Visibility=quotes.Count==0 || mode=="execute"?Visibility.Collapsed:Visibility.Visible;
        QuoteLabel.Text=selected.Length==0?"":"引用 #"+string.Join("、#",selected.Select(p=>p.Number))+
            (selected.Length==1?"　"+selected[0].Text.Replace('\n',' ').Replace('\r',' '):"　共 "+selected.Length+" 条原话");
        QuoteLabel.ToolTip=string.Join("\n",selected.Select(p=>$"#{p.Number} · {p.Speaker}　{p.Text}"));
    }
    private async void PauseClicked(object sender,RoutedEventArgs e)=>await Run(async()=>{
        Render(await Request(new {op="round.pause",peer}),true);
        Draft.Focus();
    });
    private async void FinishClicked(object sender,RoutedEventArgs e)=>await Run(async()=>{
        Render(await Request(new {op="round.finish",peer,continueId=budget!.Id}),true);
        ConfigureAgenda(false,true);
        Draft.Focus();
    });

    private record Observation(string? Seat,string Task,int[] Materials,string Reason,bool Stop,int Signals,int Calls,int Invalid,string? Summary=null);
    private async void ObserveClicked(object sender,RoutedEventArgs e)=>await Run(async()=>{
        ShowObservation(await client!.SendAsync(new {op="round.observe",peer}));
    });
    internal void ShowObservation(JsonElement data)
    {
        var note=data.Deserialize<Observation>(options)!;
        var materials=note.Materials.Length==0?"无":string.Join("、",note.Materials.Select(n=>$"#{n}"));
        var coverage=note.Calls==0?"本轮还没有成员发言。":
            $"本轮 {note.Calls} 条公开发言中，{note.Signals} 条带可用标记。";
        if(note.Invalid>0) coverage+=$"已忽略 {note.Invalid} 个无效或无法核实的标记。";
        ReviewTitle.Text=note.Stop?"调度观察　·　暂不安排下一席":"调度观察　·　建议下一席　"+note.Seat;
        var summary=string.IsNullOrWhiteSpace(note.Summary)?"":"\n\n"+note.Summary;
        Details.Text=$"建议任务　{note.Task}\n参考消息　{materials}\n\n{note.Reason}{summary}\n\n{coverage}\n"+
            "标记由成员提供，无法据此判断观点对错。\n\n"+
            "只参考本桌相邻两轮的公开线索，不含草稿。参考编号不改变实际补收范围。打开观察不会调用模型或发送消息。";
        workPreview=false;
        token=skip=null;
        ShowReview("",false);
    }

    private record MinuteEntry(int Number,string Speaker,string Label,string Text);
    private record Minute(int Number,string Question,MinuteEntry[] Entries);
    private record MinuteSource(int Number,string Label)
    {
        // The collapsed ComboBox template displays SelectionBoxItem directly.
        public override string ToString()=>Label;
    }
    private void MinuteJumpClicked(object sender,RoutedEventArgs e)
    {
        if(MinuteSources.SelectedItem is not MinuteSource source) return;
        CancelClicked(sender,e);
        JumpPost(source.Number);
    }
    private async void MinutesClicked(object sender,RoutedEventArgs e)=>await Run(async()=>{
        var data=await client!.SendAsync(new {op="round.minutes",peer});
        var groups=data.Deserialize<Minute[]>(options)!;
        var sources=new List<MinuteSource>();
        var text=new StringBuilder("按公开原话整理，编号对应桌内消息。收尾中的意见仍需你确认。\n");
        foreach(var group in groups.Reverse()) {
            sources.Add(new(group.Number,$"#{group.Number}　议题"));
            text.AppendLine().AppendLine($"议题 #{group.Number}　{group.Question}");
            foreach(var row in group.Entries) {
                sources.Add(new(row.Number,$"#{row.Number}　{row.Speaker}"));
                text.AppendLine().AppendLine($"【{row.Label}】{row.Speaker} · #{row.Number}").AppendLine(row.Text);
            }
        }
        MinuteSources.ItemsSource=sources.DistinctBy(s=>s.Number).ToArray();
        MinuteSources.SelectedIndex=0;
        ReviewTitle.Text="会议纪要　·　"+groups.Length+" 个议题";
        workPreview=false;
        Details.Text=text.ToString();
        token=skip=null;
        ShowReview("",false,true);
    });

    // This notice and the primary button are the user's send action. The preview
    // token and the final native-session check are required on both paths.
    private void UpdateSendNotice()
    {
        SendNotice.Visibility=Visibility.Collapsed;
        if(peer==null || edit!=null || readOnly || Active || pending || mode=="execute" ||
           activeDiscussionCard!=null || AutoScopeConflict || mode=="chat" && NeedsMore ||
           (mode=="chat"?ChatHold.Visibility:TopicSend.Visibility)!=Visibility.Visible) return;
        if(mode=="topic" && string.IsNullOrWhiteSpace(Draft.Text) && budget?.Paused==null) return;
        string[] keys;
        try { keys=OrderKeys(); }
        catch(InvalidOperationException) { return; }
        var recipients=(PauseEach.IsChecked==true?keys.Take(1):keys.Distinct())
            .Select(k=>chosen.First(s=>s.Key==k)).ToArray();
        var names=string.Join("、",recipients.Select(s=>s.Label));
        var queue=recipients.Any(s=>s.Route=="queue");
        var access=queue?"原权限排队，无法撤回":recipients.Any(s=>s.Route=="sidecar")?
            "沿用桌面权限":"只读接续";
        bool review=changedRosters.Contains(peer) || recipients.Any(s=>string.IsNullOrEmpty(s.ScopeStamp));
        string action=Automatic?"自动转发给":PauseEach.IsChecked==true?"仅发给":"发给";
        SendNotice.Text=review?"成员或接入状态有变化，发送前请核对范围。":
            $"{action} {names}　·　{access}";
        var safety=Automatic && SelectedTimeText() is { } time?$"\n本轮最多 {TotalLimit.Text} 次 · {time}。讨论收敛时会提前停止。":"";
        SendNotice.ToolTip=SendNotice.Text+safety+"\n本桌公开，后续发言者可补收。原会话保留记录，调用消耗额度。"+
            (queue?"\nCodex 沿用原会话权限，无法强制只读，已排队的消息无法撤回。":"");
        SendNotice.Visibility=Visibility.Visible;
    }

    private string? SelectedTimeText()=>Continue.IsChecked==true && budget!=null?
        RoundEnd(budget):RoundLimit.SelectedItem?.ToString();
    private static bool SameParticipants(string[] prior,string[] current)=>
        prior.Length==current.Length && prior.Distinct().Count()==prior.Length && prior.ToHashSet().SetEquals(current);

    internal bool PrepareDiscussion(JsonElement data,int? extra,bool direct,int? announce=null,string[]? recipients=null)
    {
        workPreview=false;
        autoPreviewToken=extensionPreviewToken=announcementToken=null;
        var targets=data.GetProperty("targets").EnumerateArray().ToArray();
        var order=data.GetProperty("order").Deserialize<string[]>(options)!;
        int calls=data.GetProperty("calls").GetInt32();
        bool dynamicOrder=data.GetProperty("pauseEach").GetBoolean();
        bool automatic=data.TryGetProperty("auto",out var auto) && auto.GetBoolean();
        bool autoLead=data.TryGetProperty("autoLead",out var lead) && lead.GetBoolean();
        var approved=automatic?order:order.Take(calls).ToArray();
        var seats=approved.Distinct().Select(k=>chosen.Single(s=>s.Key==k)).ToArray();
        bool extending=data.TryGetProperty("extension",out var previous) && previous.ValueKind==JsonValueKind.Object;
        bool announcing=data.TryGetProperty("announcement",out var notice);
        if(data.GetProperty("title").GetString()!=deskTitle || extending!=extra.HasValue ||
           announcing!=announce.HasValue ||
           (!extending && !announcing && (dynamicOrder!=(PauseEach.IsChecked==true) || automatic!=Automatic ||
               autoLead!=automatic || !(automatic?SameParticipants(order,OrderKeys()):order.SequenceEqual(OrderKeys())))) ||
           (!automatic && calls!=(dynamicOrder?1:order.Length)) ||
           !targets.Select(t=>t.GetProperty("key").GetString()).SequenceEqual(seats.Select(s=>s.Key)))
            throw new InvalidOperationException("桌名、原会话或发言安排已变，请刷新会话并重新预览。");
        var names=seats.ToDictionary(s=>s.Key,s=>s.Label);
        var limits=data.GetProperty("budget").Deserialize<Budget>(options)!;
        var close=data.GetProperty("close").GetBoolean();
        bool resume=data.GetProperty("continuing").GetBoolean();
        if((!extending && (resume!=(Continue.IsChecked==true) || limits.RoundMinutes!=SelectedRoundMinutes)) ||
           resume && (limits.Id!=budget?.Id || limits.Deadline!=budget?.Deadline))
            throw new InvalidOperationException("本轮或时限已变化，请核对高级设置并重新预览。");
        if(announce is int sourceNumber) {
            var number=sourceNumber==0?Feed.Items.Count+1:sourceNumber;
            var expected=sourceNumber==0?(mode=="chat"?string.Join("\n",Unsent().Select(p=>p.Text)):Draft.Text.Trim()):
                Feed.Items.Cast<Post>().Single(p=>p.Number==sourceNumber).Text;
            var included=(sourceNumber==0?quotes.AsEnumerable():Enumerable.Empty<int>()).Append(number).Order().ToArray();
            if(direct || automatic || extending || dynamicOrder || close || calls<1 ||
               data.GetProperty("mode").GetString()!=mode || data.TryGetProperty("workKind",out _) ||
               notice.GetProperty("source").GetInt32()!=sourceNumber || notice.GetProperty("number").GetInt32()!=number ||
               !order.SequenceEqual(AnnouncementOrder(sourceNumber,recipients)) || calls>limits.Limit-limits.Used ||
               limits.Used!=(resume?budget!.Used:0) || !int.TryParse(TotalLimit.Text,out var shown) || limits.Limit!=shown ||
               !int.TryParse(SeatLimit.Text,out var cap) || limits.PerSeat!=cap ||
               targets.Any(t=>{
                   var rows=t.GetProperty("materials").EnumerateArray().ToArray();
                   return !rows.Select(r=>r.GetProperty("number").GetInt32()).SequenceEqual(included) ||
                       rows[^1].GetProperty("来源").GetString()!="用户决定" || rows[^1].GetProperty("正文").GetString()!=expected;
               }))
                throw new InvalidOperationException("决定内容、名单或次数已变化，请重新预览。");
        }
        if(extending) {
            if(!automatic || !resume || !CanContinueAuto || budget?.Again is not { } prior ||
               !prior.Order.ToHashSet().SetEquals(order) || prior.Order.Length!=order.Length ||
               previous.GetProperty("through").GetInt32()!=prior.Through || calls!=extra ||
               previous.GetProperty("limit").GetInt32()!=budget.Limit || previous.GetProperty("perSeat").GetInt32()!=budget.PerSeat ||
               limits.RoundMinutes!=budget.RoundMinutes || limits.Limit!=Math.Max(budget.Limit,(long)budget.Used+calls) ||
               limits.PerSeat<budget.PerSeat || limits.Counts.Count!=budget.Counts.Count ||
               budget.Counts.Any(k=>limits.Counts.GetValueOrDefault(k.Key,-1)!=k.Value))
                throw new InvalidOperationException("原轮名单、次数或最后发言已变化，请重新核对续聊。");
        }
        if(automatic && (dynamicOrder || close || calls<1 || calls>limits.Limit-limits.Used ||
            limits.Used!=(resume?budget!.Used:0) ||
            (!extending && (AutoScopeConflict || !int.TryParse(TotalLimit.Text,out var total) || limits.Limit!=total ||
                !int.TryParse(SeatLimit.Text,out var perSeat) || limits.PerSeat!=perSeat)) ||
            calls>order.Sum(k=>Math.Max(0L,(long)limits.PerSeat-limits.Counts.GetValueOrDefault(k)))))
            throw new InvalidOperationException("自动接话的范围、次数或收尾设置已变化，请重新预览。");
        if(direct && (extending || mode is not ("chat" or "topic") ||
            data.GetProperty("mode").GetString()!=mode || data.TryGetProperty("workKind",out _) ||
            close!=(!automatic && Closing.IsChecked==true) || limits.Used!=(resume?budget!.Used:0) ||
            !int.TryParse(TotalLimit.Text,out int shownLimit) || shownLimit!=limits.Limit ||
            !int.TryParse(SeatLimit.Text,out int shownSeatLimit) || shownSeatLimit!=limits.PerSeat))
            throw new InvalidOperationException("讨论模式或次数已变化，未发送。请重新核对高级设置。");
        acceptQueue=targets.Any(t=>t.GetProperty("route").GetString()=="queue");
        bool changed=peer==null || changedRosters.Contains(peer) || SendNotice.Visibility!=Visibility.Visible;
        for(int i=0;i<targets.Length;i++) {
            var target=targets[i];
            var seat=seats[i];
            // Older unread posts deliberately left out by the chosen history
            // filter are normal. A missing turn in this round needs review.
            changed|=(seat.Harness,seat.Route) is not (("codex","exec" or "queue") or ("agy","sidecar")) ||
                seat.Problem!=null || string.IsNullOrEmpty(seat.ScopeStamp) ||
                !target.TryGetProperty("scopeStamp",out var stamp) || stamp.GetString()!=seat.ScopeStamp ||
                target.GetProperty("route").GetString()!=seat.Route ||
                target.GetProperty("label").GetString()!=seat.Label ||
                target.TryGetProperty("hookNote",out var warning) && !string.IsNullOrEmpty(warning.GetString()) ||
                target.GetProperty("deferred").EnumerateArray().Any(n=>n.GetInt32()>=limits.Id);
        }
        token=data.GetProperty("token").GetString();
        autoPreviewToken=automatic?token:null;
        extensionPreviewToken=extending?token:null;
        announcementToken=announcing?token:null;
        announcementSource=announce??0;
        skip=null;
        if(direct && !changed) return true;
        ReviewTitle.Text=announcing?$"传达决定　·　{calls} 席各回应一次":
            extending?$"接续{(mode=="chat"?"闲聊":"议题")} #{limits.Id}　·　最多再聊 {calls} 次":
            automatic?$"确认自动接话　·　{targets.Length} 席　最多 {calls} 次发言":
            $"确认共享范围　·　{targets.Length} 席　{calls} 次发言";
        var scope=$"原会话将收到桌名「{deskTitle}」、{(mode=="chat"?"闲聊":"议题")}说明和本次材料。";
        if(announcing) scope+=announce==0?"首次投递时记入决定板。只发决定和所选引用。":
            $"只发已保存的决定 #{announce}，不附带草稿和原选项。已回应者跳过。";
        var schedule=announcing?"传达决定":automatic?"自动接话":dynamicOrder?"动态顺序":"固定顺序";
        var sequence=automatic?$"{names[order[0]]} 先发　·　可参与　"+string.Join("、",approved.Select(k=>names[k])):
            string.Join(" → ",approved.Select(k=>names[k]))+
            (close && approved.Length==order.Length?"（最后收尾）":"");
        var timing=resume?"续本轮，"+RoundEnd(limits):limits.RoundMinutes==0?"新一轮，不限整轮":
            $"新一轮，整轮 {limits.RoundMinutes} 分钟，从确认发送起计时";
        if(autoLead && data.TryGetProperty("openingReason",out var reason)) sequence+="。"+reason.GetString();
        var quota=automatic && limits.PerSeat>=limits.Limit?
            $"{timing}。圆桌按讨论进展分配发言，整轮最多 {limits.Limit} 次，已用 {limits.Used} 次。每次发言最多等待十分钟。调用可能消耗额度。":
            $"{timing}。每次发言最多等待十分钟。总上限 {limits.Limit}，已用 {limits.Used}，每席最多 {limits.PerSeat} 次。调用可能消耗额度。";
        if(extending) {
            var prior=budget!;
            var index=Array.IndexOf(HistoryModes,prior.History??"current");
            if(index<0 || prior.History=="selected") throw new InvalidOperationException("无法核对原轮补收范围。");
            scope+=$" 沿用原名单，补收范围为「{History.Items[index]}」。";
            sequence+="。"+previous.GetProperty("reason").GetString();
            static string Change(int before,int after)=>before==after?$"{before} 不变":$"{before} → {after}";
            quota=$"{timing}。已用 {limits.Used} 次。总上限 {Change(prior.Limit,limits.Limit)}，每席上限 {Change(prior.PerSeat,limits.PerSeat)}。"+
                "每次发言最多等待十分钟。调用可能消耗额度。";
        }
        var forwarding=automatic?$"确认后最多发言 {calls} 次。圆桌只在名单内选人，自动转发未读答复，不再逐席确认。可提前停止，末次视情况归纳。插话或暂停后需重新确认。":
            dynamicOrder?"本次仅确认一席。下一位由你选择并确认。":
            "按上述顺序转发，每次另附前面各席尚未送达的新答复。插话或暂停后需重新预览。";
        if(announcing)
            forwarding=$"按发言名单依次发送，共 {calls} 次调用。不转发彼此的回应，每人可独立提异议。「已解决」不会提前结束。收齐后停止，不派发任务。";
        else if(mode=="chat" && limits.Chat && !dynamicOrder && calls>1)
            forwarding=(automatic?"仅在上述名单内自动接话。":"按上述顺序转发。")+
                "本轮中长按确认的补充会在当前答复核实后交给下一席，后续各席可补收。暂停后需重新核对。";
        const string queue="排队的 Codex 沿用原会话权限，无法强制只读。停止转发也无法撤回已排队的消息。排队材料会作为本机 CLI 参数传递。";
        const string visibility="本次只投递给列出的席位。发言在桌内公开，后续接话者可补收。";
        const string caution="模型可能引用私有信息，请勿同时操作原窗口。";
        var details=new StringBuilder().AppendLine(scope).AppendLine(schedule+"　"+sequence).AppendLine(quota);
        if(dynamicOrder || automatic) details.AppendLine(forwarding);
        if(acceptQueue) details.AppendLine(queue);
        details.AppendLine(visibility+caution);
        var cards=new List<DiscussionPreview.Card>();
        for(int i=0;i<targets.Length;i++) {
            var target=targets[i];
            var seat=seats[i];
            var route=target.GetProperty("route").GetString() switch {
                "queue" when seat.Harness=="codex"=>"原进程排队，沿用原权限",
                "exec" when seat.Harness=="codex"=>"独立进程接续，使用只读沙箱",
                "sidecar" when seat.Harness=="agy"=>"以用户输入接收，沿用桌面权限",
                _=>throw new InvalidOperationException("无法确认投递方式。")
            };
            var steps=approved.Select((k,index)=>(k,index)).Where(x=>x.k==seat.Key).Select(x=>x.index+1+limits.Used);
            var heading=automatic?(i==0?"先发　":limits.Counts.GetValueOrDefault(seat.Key)>=limits.PerSeat?
                "已到单席上限　":"可接话　")+seat.Label:$"第 {string.Join("、",steps)} 次　{seat.Label}";
            details.AppendLine().AppendLine(heading+"　"+route);
            var info=new List<DiscussionPreview.Field> {
                new("原会话",$"{seat.Engine}　{seat.Title}"),
                new("工作区",seat.Cwd??"未提供"),
                new("会话 ID",seat.Id)
            };
            if(target.TryGetProperty("waitHint",out var waitingHint) && waitingHint.GetString() is {Length:>0} hint) {
                details.AppendLine(hint);
                info.Add(new("排队",hint,true));
            }
            if(target.TryGetProperty("hookNote",out var participantNote) && participantNote.GetString() is {Length:>0} participantWarning) {
                details.AppendLine(participantWarning);
                info.Add(new("参会插件",participantWarning,true));
            }
            if(!string.IsNullOrEmpty(seat.Problem)) info.Add(new("注意",seat.Problem,true));
            if(target.TryGetProperty("model",out var m)) {
                var model=m.GetString()+"　"+(target.TryGetProperty("effort",out var f)?f.GetString():"");
                details.AppendLine("上轮模型　"+model);
                info.Add(new("上轮模型",model));
            }
            details.AppendLine(seat.Detail.TrimEnd());
            var length="";
            if(target.TryGetProperty("chars",out var chars)) {
                length=$"预览时首份输入共 {chars.GetInt32()} 字符（含说明）。";
                details.AppendLine(length);
            }
            var deferred=target.GetProperty("deferred").Deserialize<int[]>(options)!;
            if(deferred.Length>0) {
                var delayed=$"暂不发送 {deferred.Length} 条消息，仍未读　#"+string.Join("、#",deferred);
                details.AppendLine(delayed);
                info.Add(new("暂缓",delayed,true));
            }
            var materials=new List<DiscussionPreview.Material>();
            foreach(var r in target.GetProperty("materials").EnumerateArray()) {
                var cites=r.TryGetProperty("sources",out var sources)?sources.Deserialize<int[]>():
                    r.TryGetProperty("quotes",out var qs)?qs.Deserialize<int[]>():null;
                var citation=cites is {Length:>0}?"（引用 #"+string.Join("、#",cites)+"）":
                    r.TryGetProperty("quote",out var q) && q.ValueKind==JsonValueKind.Number?"（引用 #"+q.GetInt32()+"）":"";
                var source=$"#{r.GetProperty("number").GetInt32()} 【{r.GetProperty("来源").GetString()}】{citation}";
                var body=r.GetProperty("正文").GetString();
                details.Append(source).AppendLine(body);
                materials.Add(new(source,body));
            }
            cards.Add(new(heading,route,info,$"首份材料 {materials.Count} 条　"+length,materials));
        }
        if(!dynamicOrder && !automatic) details.AppendLine().Append(forwarding);
        Discussion.Present(new(schedule,sequence,[new("共享内容",scope),new("可见范围",visibility),
            new("转发方式",forwarding),new("额度",quota)],acceptQueue?queue+"\n"+caution:caution,cards));
        Details.Text=details.ToString();
        if(direct) ReviewTitle.Text="请核对成员、权限或暂缓材料　·　"+ReviewTitle.Text;
        var action=automatic?(acceptQueue?"同意以原权限排队并自动接话":"确认自动接话"):
            acceptQueue?"同意以原权限排队并共享":"同意共享并发起";
        if(extending) action=acceptQueue?"同意以原权限排队并续聊":"确认续聊";
        if(announcing) action=acceptQueue?"同意以原权限排队并传达":"确认传达决定";
        ShowReview(action,true,discussion:true);
        return false;
    }
}
