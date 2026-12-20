using System.IO;
using System.Text;
using System.Text.Json;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;

namespace YuanTable;

public partial class RoundView
{
    private enum Channel { Chat,Directive,Task }
    private record SideChat(string MessageId,string Key,string Label,int Number,string Phase,bool Active,string BatchId);
    private record ChannelTarget(string Key,string Label,string? Route,string? Cwd,string? WaitHint,
        string? MessageId,int? Number,bool Available,string? Reason);
    private record ChannelPreview(string Token,string Text,ChannelTarget[] Targets,string? BatchId,
        ChannelTarget[]? Skipped,bool Broadcast);
    private record ChannelReview(string Peer,Channel Mode,ChannelPreview Data,string Input);
    private sealed class ChannelDraft
    {
        public string Text="";
        public string[] Keys=[];
        public string? Batch;
        public int? Number;
        public string? Job;
    }
    // Keep each text and its addressing separate from the task form. These
    // short-lived drafts never carry a token or imply consent after navigation.
    private readonly Dictionary<(string Desk,Channel Mode),ChannelDraft> channelDrafts=[];
    private Channel channel;
    private string? channelPeer;
    private bool dispatchPaused,loadingChannel;
    private SideChat[] sideChats=[];
    private ChannelReview? channelReview;
    private readonly Button chatTab=new(){Content="聊天"},directiveTab=new(){Content="指令"},taskTab=new(){Content="派任务"};
    private readonly Button channelPreview=new(){Height=30,Padding=new(9,0,9,0)};
    private readonly Button clearRecipient=new(){Content="改发全体",Height=25,Padding=new(6,0,6,0)};
    private readonly TextBlock recipients=new(){TextWrapping=TextWrapping.Wrap,MaxHeight=43,VerticalAlignment=VerticalAlignment.Center};
    private readonly TextBlock channelNote=new(){TextWrapping=TextWrapping.Wrap,FontSize=12,VerticalAlignment=VerticalAlignment.Center};
    private readonly TextBlock channelHint=new(){IsHitTestVisible=false,TextWrapping=TextWrapping.Wrap,Margin=new(10,7,8,0)};
    private readonly TextBox channelText=new(){Height=58,TextWrapping=TextWrapping.Wrap,VerticalContentAlignment=VerticalAlignment.Top,
        MaxLength=4096,VerticalScrollBarVisibility=ScrollBarVisibility.Auto};
    private readonly StackPanel channelEditor=new(),sideRows=new();
    private readonly ScrollViewer sideStrip=new(){MaxHeight=86,VerticalScrollBarVisibility=ScrollBarVisibility.Auto,
        HorizontalScrollBarVisibility=ScrollBarVisibility.Disabled,Visibility=Visibility.Collapsed};
    private static readonly Brush DirectiveInk=Brushes.SandyBrown;

    private void InitChannels()
    {
        sideStrip.Content=sideRows;
        ExecutionChannels.Children.Add(sideStrip);
        var tabs=new WrapPanel { Margin=new(0,0,0,6) };
        foreach(var (button,kind) in new[]{(chatTab,Channel.Chat),(directiveTab,Channel.Directive),(taskTab,Channel.Task)}) {
            button.Width=62;
            button.Height=29;
            button.Margin=new(0,0,4,0);
            button.FontSize=14;
            button.Click+=(_,_)=>{ if(button.IsEnabled && !busy) SwitchChannel(kind); };
            tabs.Children.Add(button);
        }
        var mention=new Button { Content="@ 选席",Height=27,Padding=new(7,0,7,0) };
        mention.Click+=(_,_)=>{
            var menu=new ContextMenu { PlacementTarget=mention,Background=(Brush)FindResource("Panel"),
                Foreground=(Brush)FindResource("Ink"),BorderBrush=(Brush)FindResource("Stroke") };
            foreach(var seat in chosen) {
                var option=new MenuItem { Header=seat.Label,ToolTip=seat.Detail };
                option.Click+=(_,_)=>ChooseExecutionSeat(seat.Key);
                menu.Items.Add(option);
            }
            menu.IsOpen=true;
        };
        tabs.Children.Add(mention);
        ExecutionChannels.Children.Add(tabs);
        ExecutionChannels.Children.Add(channelEditor);
        var addresses=new DockPanel { Margin=new(0,0,0,6) };
        DockPanel.SetDock(clearRecipient,Dock.Right);
        clearRecipient.Click+=(_,_)=>{
            if(channel!=Channel.Directive || SelectedOrderNumber!=null) return;
            CurrentChannelDraft.Number=null;
            CurrentChannelDraft.Job=null;
            ChannelButtons();
        };
        addresses.Children.Add(clearRecipient);
        addresses.Children.Add(recipients);
        channelEditor.Children.Add(addresses);
        var input=new Grid();
        input.Children.Add(channelText);
        channelHint.Foreground=(Brush)FindResource("Muted");
        input.Children.Add(channelHint);
        channelEditor.Children.Add(input);
        channelText.TextChanged+=(_,_)=>{
            if(loadingChannel || channelPeer==null || channel==Channel.Task) return;
            var draft=CurrentChannelDraft;
            draft.Text=channelText.Text;
            draft.Keys=Address(draft.Text,chosen).Keys;
            draft.Batch=null;
            ChannelButtons();
        };
        channelText.PreviewKeyDown+=(_,e)=>{
            if(e.Key!=Key.Enter || Keyboard.Modifiers is not (ModifierKeys.None or ModifierKeys.Control)) return;
            e.Handled=true;
            if(!e.IsRepeat) RequestChannelPreview();
        };
        var actions=new DockPanel { Margin=new(0,7,0,0) };
        DockPanel.SetDock(channelPreview,Dock.Right);
        channelPreview.Click+=(_,_)=>RequestChannelPreview();
        channelPreview.Style=(Style)FindResource("Primary");
        actions.Children.Add(channelPreview);
        channelNote.Margin=new(0,0,8,0);
        actions.Children.Add(channelNote);
        channelEditor.Children.Add(actions);
    }

    private ChannelDraft CurrentChannelDraft
    {
        get {
            var key=(channelPeer!,channel);
            if(!channelDrafts.TryGetValue(key,out var draft)) channelDrafts[key]=draft=new();
            return draft;
        }
    }
    private bool HasChannelDraft(string table)=>channelDrafts.Any(entry=>entry.Key.Desk==table &&
        !string.IsNullOrWhiteSpace(entry.Value.Text));
    private void ResetChannels()
    {
        channelPeer=null;
        channelReview=null;
        dispatchPaused=false;
        sideChats=[];
        sideRows.Children.Clear();
        sideStrip.Visibility=Visibility.Collapsed;
    }
    private void RefreshChannels(State state)
    {
        dispatchPaused=state.DispatchPaused;
        if(mode!="execute") { ResetChannels();return; }
        bool changed=channelPeer!=peer;
        channelPeer=peer;
        if(changed) { channel=Channel.Chat;channelReview=null; }
        var chats=state.SideChats??[];
        if(changed || !chats.SequenceEqual(sideChats)) {
            sideChats=chats;
            RenderSideChats();
        }
        if(channelDrafts.TryGetValue((peer!,Channel.Chat),out var draft) && draft.Batch is string id) {
            // A fully queued question still belongs to the user. Clear only
            // its own unchanged draft after a recipient actually gets a turn.
            if(state.Posts.Any(p=>p.Author=="user" && p.BatchId==id && !p.Withdrawn)) {
                channelDrafts.Remove((peer!,Channel.Chat));
                if(channel==Channel.Chat) changed=true;
            } else if(state.Waiting?.Any(w=>w.BatchId==id)!=true) draft.Batch=null;
        }
        if(changed) LoadChannel();
    }
    private void RenderSideChats()
    {
        sideRows.Children.Clear();
        sideStrip.Visibility=Shown(sideChats.Length>0);
        foreach(var chat in sideChats) {
            var row=new DockPanel { Margin=new(0,0,0,5) };
            void Add(string title,string op) {
                var action=new Button {Content=title,Height=25,Padding=new(6,0,6,0),Margin=new(4,0,0,0),
                    Tag=chat.MessageId,IsEnabled=!readOnly || op=="round.inspect" || op=="round.stop"};
                action.Click+=async(_,_)=>{
                    if(!action.IsEnabled || !Body.IsEnabled || !sideChats.Any(c=>c.MessageId==chat.MessageId && c.Active==chat.Active)) return;
                    if(op=="round.inspect") await Run(()=>InspectAsync(chat.MessageId));
                    else await Run(async()=>Render(await Request(DeliveryCommand(op,chat.MessageId)),true));
                };
                DockPanel.SetDock(action,Dock.Right);
                row.Children.Add(action);
            }
            if(chat.Active) Add("停止等待","round.stop");
            else { Add("核对回执","round.recover");Add("查看投递","round.inspect"); }
            row.Children.Add(new TextBlock {Text=$"聊天 #{chat.Number} · {chat.Label} · "+chat.Phase,ToolTip=chat.Phase,
                VerticalAlignment=VerticalAlignment.Center,TextTrimming=TextTrimming.CharacterEllipsis,
                Foreground=chat.Active?(Brush)FindResource("Ink"):DirectiveInk});
            sideRows.Children.Add(row);
        }
    }
    private void LoadChannel()
    {
        if(channel==Channel.Task) return;
        loadingChannel=true;
        try {
            channelText.Text=CurrentChannelDraft.Text;
            channelText.CaretIndex=channelText.Text.Length;
            channelText.AcceptsReturn=channel==Channel.Chat;
        } finally { loadingChannel=false; }
    }
    internal void ActivateQuickOrders()=>SwitchChannel(Channel.Task);
    private void SwitchChannel(Channel next)
    {
        if(mode!="execute" || peer==null || channelPeer!=peer) return;
        channel=next;
        LoadChannel();
        Buttons();
        FocusChannel();
    }
    private void FocusChannel()
    {
        if(channel==Channel.Task) QuickInput.Focus();
        else channelText.Focus();
    }
    private void AddressChannel(string target)
    {
        if(channelPeer!=peer || !channelText.IsEnabled || channelText.IsReadOnly || busy ||
            !Body.IsEnabled || !chosen.Any(s=>s.Key==target)) return;
        var (keys,goal,error)=Address(channelText.Text,chosen);
        var selected=keys.ToList();
        if(!selected.Remove(target)) selected.Add(target);
        channelText.Text=AddressedText(selected.ToArray(),error==""?goal:channelText.Text.TrimStart('@','＠'));
        channelText.CaretIndex=channelText.Text.Length;
        channelText.Focus();
    }
    private void ChannelButtons()
    {
        bool visible=peer!=null && channelPeer==peer && mode=="execute" && edit==null && (Parallel || !Active && !pending);
        ExecutionChannels.Visibility=Shown(visible);
        if(!visible) return;
        sideStrip.IsEnabled=!busy && client!=null;
        foreach(var (tab,kind) in new[]{(chatTab,Channel.Chat),(directiveTab,Channel.Directive),(taskTab,Channel.Task)}) {
            tab.Style=(Style)FindResource(channel==kind?"ActiveTab":"ModeTab");
            tab.IsEnabled=!busy && client!=null;
        }
        directiveTab.Foreground=DirectiveInk;
        directiveTab.BorderBrush=channel==Channel.Directive?DirectiveInk:Brushes.Transparent;
        channelEditor.Visibility=Shown(channel!=Channel.Task);
        if(channel==Channel.Task) return;
        bool command=channel==Channel.Directive;
        var draft=CurrentChannelDraft;
        var (keys,goal,error)=Address(channelText.Text,chosen);
        if(command && SelectedOrderNumber is int number) {
            draft.Number=number;
            draft.Job=SelectedOrderTarget?.Id;
        }
        var selected=command && draft.Number!=null && keys.Length==0;
        var job=selected?executions.FirstOrDefault(x=>x.InputNumber==draft.Number && x.Id==draft.Job):null;
        if(error=="") {
            if(!draft.Keys.SequenceEqual(keys)) error="原点名席位已变，请重新 @ 选席。";
            else if(selected && job==null) error=$"任务 #{draft.Number} 已结束或不可用，请重新选任务或 @ 点名。";
            else if(!command && dispatchPaused) error="已暂停派发。恢复后才能发送聊天。";
            else if(!command && draft.Batch!=null) error="本条已排队，尚未投递。可改写下一条。";
            else if(command && (goal.Length>750 || goal.IndexOfAny(['\r','\n'])>=0)) error="指令限单行 750 字。";
            else if(!command && goal.Length>3500) error="聊天限 3500 字。";
        }
        var audience=keys.Length>0?string.Join("、",keys.Select(QuickName)):job!=null?$"#{job.InputNumber} · {job.Label}":
            command?"本桌全部执行任务，先核对名单":"空闲成员，跳过忙席";
        clearRecipient.Visibility=Shown(selected && SelectedOrderNumber==null);
        recipients.Text=error!=""?error:(command?"指令 → ":"聊天 → ")+audience;
        recipients.ToolTip=recipients.Text;
        recipients.Foreground=command || error!=""?DirectiveInk:(Brush)FindResource("Mint");
        channelHint.Text=command?"调整当前任务，@ 点名或在看板选任务":"仅发本条，@ 忙席等其空闲";
        channelHint.Visibility=Shown(channelText.Text.Length==0);
        AutomationProperties.SetName(channelText,command?"执行指令":"执行中聊天");
        channelText.IsReadOnly=readOnly;
        channelText.BorderBrush=command?DirectiveInk:(Brush)FindResource("Stroke");
        channelPreview.Content=command?"核对指令":"核对聊天";
        channelPreview.Background=command?DirectiveInk:(Brush)FindResource("Mint");
        channelPreview.BorderBrush=channelPreview.Background;
        channelPreview.IsEnabled=error=="" && !busy && !readOnly && client!=null && goal.Length>0 && Body.IsEnabled;
        channelNote.Text=command?"只调整现有任务，不追加调用":"回车预览 · 每席一次";
        channelNote.Foreground=(Brush)FindResource("Muted");
    }
    private void RequestChannelPreview()
    {
        if(peer==null || channelPeer!=peer || channel==Channel.Task || !channelPreview.IsEnabled || !Body.IsEnabled) return;
        var (keys,text,error)=Address(channelText.Text,chosen);
        if(error!="" || text=="" || !CurrentChannelDraft.Keys.SequenceEqual(keys)) return;
        if(channel==Channel.Chat) {
            var input=channelText.Text;
            _=Run(async()=>{
                var response=await client!.SendAsync(new {op="round.sidePreview",peer,text,targets=keys});
                if(input!=channelText.Text) throw new InvalidOperationException("消息已变化，请重新核对。");
                ShowChannelPreview(response,text,keys,null);
            });
            return;
        }
        var draft=CurrentChannelDraft;
        var job=keys.Length==0 && draft.Number!=null?
            executions.FirstOrDefault(x=>x.Id==draft.Job && x.InputNumber==draft.Number):null;
        if(keys.Length==0 && draft.Number!=null && job==null) {
            Status.Text="原任务已变化，请重新选择，未广播。";
            return;
        }
        _=Run(()=>PreviewDirective(text,keys,job,false));
    }
    private async Task PreviewDirective(string text,string[] targets,Execution? job,bool quick)
    {
        var input=quick?QuickInput.Text:channelText.Text;
        var response=await client!.SendAsync(new {op="round.directivePreview",peer,text,targets,messageId=job?.Id});
        if(input!=(quick?QuickInput.Text:channelText.Text)) throw new InvalidOperationException("指令已变化，请重新核对。");
        ShowChannelPreview(response,text,targets,job,quick);
    }
    private string[] CurrentTaskKeys()=>executions.Select(job=>job.Key)
        .Concat(waiting.Where(row=>row.IsTask).Select(row=>row.Key)).ToArray();
    private static bool SameRecipients(IEnumerable<string> expected,IEnumerable<ChannelTarget> actual)=>
        expected.Order(StringComparer.Ordinal).SequenceEqual(actual.Select(r=>r.Key).Order(StringComparer.Ordinal));
    private bool MatchingTask(ChannelTarget row)
    {
        var job=executions.FirstOrDefault(x=>x.Key==row.Key);
        if(job!=null) return row.MessageId==job.Id && row.Number==job.InputNumber &&
            (!row.Available || job.Active && !job.Stopping && job.CanSteer);
        return !row.Available && row.Number==null && row.MessageId==waiting.FirstOrDefault(w=>w.IsTask && w.Key==row.Key)?.Id;
    }
    private bool CanSendChannel(ChannelReview review)
    {
        if(peer!=review.Peer || channel!=review.Mode || mode!="execute" ||
            review.Input!=(channel==Channel.Task?QuickInput.Text:channelText.Text)) return false;
        var data=review.Data;
        if(channel==Channel.Chat) return !dispatchPaused;
        return data.Targets.Any(row=>row.Available) && data.Targets.All(MatchingTask) &&
            (!data.Broadcast || SameRecipients(CurrentTaskKeys(),data.Targets));
    }
    private void ShowChannelPreview(JsonElement response,string text,string[] keys,Execution? job,bool quick=false)
    {
        bool chat=channel==Channel.Chat;
        var data=response.Deserialize<ChannelPreview>(options)!;
        var rows=data.Targets;
        var skipped=data.Skipped??[];
        bool broadcast=!chat && keys.Length==0 && job==null;
        var expected=job!=null?[job.Key]:keys.Length>0?keys:chat?chosen.Select(s=>s.Key).ToArray():CurrentTaskKeys();
        if(peer==null || channelPeer!=peer || quick!=(channel==Channel.Task) ||
            string.IsNullOrEmpty(data.Token) || data.Text!=text || rows==null ||
            chat && (string.IsNullOrEmpty(data.BatchId) || rows.Length==0 || keys.Length>0 && skipped.Length>0) ||
            !chat && (data.Broadcast!=broadcast || skipped.Length>0 || !rows.All(MatchingTask)) ||
            !SameRecipients(expected,rows.Concat(skipped)) || job!=null && rows[0].MessageId!=job.Id ||
            rows.Concat(skipped).Any(row=>!chosen.Any(s=>s.Key==row.Key && s.Label==row.Label)))
            throw new InvalidDataException("接收成员、任务或原文已变，请重新核对。");
        var details=new StringBuilder($"「{deskTitle}」　");
        string action;
        bool canSend;
        if(chat) {
            action=$"确认聊天 · {rows.Length} 次";
            canSend=true;
            ReviewTitle.Text="执行中聊天　·　确认接收席";
            details.AppendLine($"每席回复一次，最多调用 {rows.Length} 次，不占暂停讨论的余额。")
                .AppendLine("本次只发下方文字，不附历史或任务。原话和答复在本桌公开，其他成员以后可能补收。")
                .AppendLine("仅作文字交流，不转向任务、不增加权限。原会话会保留记录，已投递的消息无法撤回。");
            foreach(var row in rows) {
                var seat=chosen.Single(s=>s.Key==row.Key);
                string route=row.Route switch {
                    "queue" when seat.Harness=="codex"=>"Codex 原进程排队，沿用原权限，文字经本机命令行传递",
                    "exec" when seat.Harness=="codex"=>"Codex 独立只读接续",
                    "sidecar" when seat.Harness=="agy"=>"Antigravity App 原窗口，沿用原权限",
                    _=>throw new InvalidDataException("无法核对原会话投递方式。")
                };
                if(!string.Equals(row.Cwd,seat.Cwd,StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException("原会话工作区已变化。");
                details.AppendLine().AppendLine($"{row.Label}　·　{route}").AppendLine(seat.Detail.TrimEnd());
                if(!string.IsNullOrEmpty(row.WaitHint)) details.AppendLine(row.WaitHint);
            }
            foreach(var row in skipped) details.AppendLine().AppendLine($"跳过 {row.Label}　·　{row.Reason}");
        } else {
            var count=rows.Count(r=>r.Available);
            canSend=count>0;
            action=broadcast?$"确认广播 · {count} 席":$"确认下达 · {count} 席";
            ReviewTitle.Text=broadcast?"核对指令　·　本桌全部执行任务":"核对指令　·　定向转向";
            details.AppendLine($"可递交 {count} 席，无法递交 {rows.Length-count} 席。不增加模型调用。")
                .AppendLine("正文和各席状态保存在本桌，不作为讨论材料转发。只调整当前任务，权限不扩大。")
                .AppendLine("下一次受支持的钩子才可能递交。原操作无法撤回，转向后旧审批卡失效，原窗口的旧操作请先拒绝。");
            if(rows.Length==0) details.AppendLine("本桌没有执行任务，未发送。");
            foreach(var row in rows) {
                var task=executions.FirstOrDefault(x=>x.Id==row.MessageId);
                var name=task==null?row.Label:$"#{task.InputNumber} · {row.Label}";
                details.AppendLine().AppendLine(name+"　·　"+(row.Available?"等待下一个可用钩子":"不递交　"+row.Reason));
                if(task!=null) details.AppendLine(task.Goal).AppendLine(chosen.Single(s=>s.Key==row.Key).Detail.TrimEnd());
            }
        }
        Details.Text=details.AppendLine().AppendLine(chat?"【本次消息】":"【本次指令】").Append(text).ToString();
        token=skip=null;
        reminderReview=null;
        inspectingExecution=workPreview=false;
        ShowReview(action,canSend);
        channelReview=new(peer,channel,data,quick?QuickInput.Text:channelText.Text);
    }
    private async Task SendChannel(ChannelReview review)
    {
        bool chat=review.Mode==Channel.Chat;
        try {
            if(!CanSendChannel(review)) throw new InvalidOperationException("执行任务或接收范围已变，未发送。");
            string op=chat?"round.sideSend":"round.directiveSend";
            var state=await Request(new {op,peer,token=review.Data.Token,confirmed=true});
            if(chat) {
                if(CurrentChannelDraft.Text==review.Input) CurrentChannelDraft.Batch=review.Data.BatchId;
            } else if(review.Mode==Channel.Task) QuickSent("steer");
            else channelDrafts.Remove((review.Peer,Channel.Directive));
            Render(state,false);
            if(!chat) SwitchChannel(Channel.Chat);
            else FocusChannel();
        } finally { QuickResetReview(); }
    }
}
