using System.IO;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Threading;

namespace YuanTable;

public partial class RoundView
{
    // Keep private drafts outside the public post stream. No delivery token,
    // native session, quote text or prior consent is persisted in this file.
    private record ChatPart([property:JsonPropertyName("id")] string Id,
                            [property:JsonPropertyName("text")] string Text);
    private record ChatQueueInfo(string? MessageId,string[] Queued);
    private sealed class ComposerDraft
    {
        public string Chat { get; set; }="";
        public string Topic { get; set; }="";
        public string? TopicQueueId { get; set; }
        public string? Editing { get; set; }
        public List<ChatPart> Parts { get; set; }=[];
    }
    private ComposerDraft composerDraft=new();
    private readonly Dictionary<string,ComposerDraft> unsavedDrafts=new();
    private string? composerPath,composerMode,composerPeer;
    private bool restoringDraft,draftDirty,imeActive,enterDown;
    private ChatQueueInfo? chatQueue;
    private readonly DispatcherTimer draftSave=new(){Interval=TimeSpan.FromMilliseconds(240)};
    private readonly DispatcherTimer holdTimer=new(){Interval=TimeSpan.FromMilliseconds(16)};
    private bool mouseHold;
    private long holdStart;
    private string? holdTicket;
    private string? heldScope;
    private const int HoldMilliseconds=720;

    private bool CurrentChat=>mode=="chat" && budget is { Chat:true,Ended:false } &&
        (budget.RoundMinutes==0 || budget.Deadline>DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    private bool HasComposerDraft=>composerDraft.Parts.Count>0 ||
        !string.IsNullOrWhiteSpace(composerDraft.Chat) || !string.IsNullOrWhiteSpace(composerDraft.Topic);
    private string ComposerPath(string table)=>DeskPreferences.DraftPath(client!.DataDirectory,table);
    private bool HasComposerDraftFor(string table)=>HasChannelDraft(table) || (composerPeer==table?HasComposerDraft:
        unsavedDrafts.ContainsKey(table) || (client!=null && File.Exists(ComposerPath(table))));
    private bool WaitingForSession(string id)=>waiting.Any(w=>w.ChatIds?.Contains(id)==true);
    private bool Queued(string id)=>chatQueue?.Queued.Contains(id)==true || WaitingForSession(id);
    private ChatPart[] Unsent()=>composerDraft.Parts.Where(p=>!Queued(p.Id)).ToArray();
    private bool NeedsMore
    {
        get {
            if(!CurrentChat || Continue.IsChecked!=true || !Automatic || !CanContinueAuto ||
               budget?.Again is not { } prior || History.SelectedIndex<0 ||
               HistoryModes[History.SelectedIndex]!=budget.History) return false;
            if(budget.Used<budget.Limit && prior.Order.All(k=>budget.Counts.GetValueOrDefault(k)<budget.PerSeat))
                return false;
            // The shortcut can never silently put back a seat the user removed
            // or a wider history setting. A changed form uses normal preview.
            try { return SameParticipants(prior.Order,OrderKeys()); }
            catch(InvalidOperationException) { return false; } // Preview reports the invalid order.
        }
    }

    private void InitComposer()
    {
        draftSave.Tick+=(_,_)=>FlushComposer();
        Draft.TextChanged+=(_,_)=>{
            CancelHold();
            if(restoringDraft || composerPeer==null || composerMode=="execute") return;
            if(composerMode=="chat") composerDraft.Chat=Draft.Text;
            else {
                composerDraft.Topic=Draft.Text;
                composerDraft.TopicQueueId=null;
            }
            draftDirty=true;
            draftSave.Stop();
            draftSave.Start();
        };
        Draft.PreviewKeyUp+=(_,e)=>{
            if(e.Key==Key.Enter) { enterDown=false; CancelHold(); }
        };
        Draft.LostKeyboardFocus+=(_,_)=>{ enterDown=imeActive=false; CancelHold(); FlushComposer(); };
        TextCompositionManager.AddPreviewTextInputStartHandler(Draft,(_,_)=>{ imeActive=true; CancelHold(); });
        TextCompositionManager.AddPreviewTextInputHandler(Draft,(_,_)=>imeActive=false);
        IsVisibleChanged+=(_,_)=>{ if(!IsVisible) { CancelHold(); FlushComposer(); } };
        ChatHold.PreviewMouseLeftButtonDown+=(_,e)=>{
            e.Handled=true;
            if(!imeActive && !enterDown && !holdTimer.IsEnabled && ChatHold.CaptureMouse()) BeginHold(true);
        };
        ChatHold.PreviewMouseLeftButtonUp+=(_,e)=>{ e.Handled=true; CancelHold(); };
        ChatHold.LostMouseCapture+=(_,_)=>{ if(mouseHold) CancelHold(); };
        ChatHold.MouseLeave+=(_,_)=>{ if(mouseHold) CancelHold(); };
        holdTimer.Tick+=HoldTick;
    }
    internal void FlushComposer()
    {
        draftSave.Stop();
        if(!draftDirty || composerPeer==null) return;
        if(composerPath==null) {
            unsavedDrafts[composerPeer]=composerDraft;
            return;
        }
        try {
            if(composerDraft.Parts.Count==0 && composerDraft.Chat=="" && composerDraft.Topic=="") {
                if(File.Exists(composerPath)) File.Delete(composerPath);
            } else {
                Directory.CreateDirectory(Path.GetDirectoryName(composerPath)!);
                var temp=composerPath+".tmp";
                File.WriteAllBytes(temp,JsonSerializer.SerializeToUtf8Bytes(composerDraft));
                File.Move(temp,composerPath,true);
            }
            unsavedDrafts.Remove(composerPeer);
            DraftWarning.Visibility=Visibility.Collapsed;
            draftDirty=false;
        } catch(Exception ex) {
            unsavedDrafts[composerPeer]=composerDraft;
            DraftWarning.Text="草稿只保留到退出，未能保存到本机。"+ex.Message;
            DraftWarning.Visibility=Visibility.Visible;
        }
    }
    private void ResetComposer()
    {
        CancelHold();
        FlushComposer();
        composerPath=composerPeer=composerMode=null;
        draftDirty=enterDown=imeActive=false;
        chatQueue=null;
        composerDraft=new();
        DraftWarning.Visibility=Visibility.Collapsed;
        StagedMessages.ItemsSource=null;
    }
    private void RenderComposer(State state,bool reset)
    {
        if(peer==null) return;
        bool switched=composerPeer!=peer;
        if(switched) {
            ResetComposer();
            composerPeer=peer;
            var path=ComposerPath(peer);
            try {
                if(File.Exists(path)) {
                    var saved=JsonSerializer.Deserialize<ComposerDraft>(File.ReadAllBytes(path));
                    if(saved?.Chat==null || saved.Topic==null || saved.Parts==null ||
                        saved.Parts.Any(p=>p==null || !Guid.TryParseExact(p.Id,"N",out _) || string.IsNullOrWhiteSpace(p.Text)) ||
                        saved.Parts.Select(p=>p.Id).Distinct().Count()!=saved.Parts.Count)
                        throw new InvalidDataException("草稿格式不正确。");
                    composerDraft=saved;
                }
                composerPath=path;
            } catch(Exception ex) {
                DraftWarning.Text="本桌草稿读取失败，已保留原文件。新草稿只保留到退出。"+ex.Message;
                DraftWarning.Visibility=Visibility.Visible;
            }
            if(unsavedDrafts.TryGetValue(peer,out var local)) { composerDraft=local; draftDirty=true; }
        }
        bool topicSent=false;
        if(composerDraft.TopicQueueId is string queueId && !waiting.Any(w=>w.Id==queueId)) {
            composerDraft.TopicQueueId=null;
            topicSent=state.Posts.Any(p=>p.Author=="user" && p.QueueId==queueId);
            if(topicSent) composerDraft.Topic="";
            draftDirty=true;
            FlushComposer();
        }
        bool changeMode=mode!=composerMode || topicSent && mode=="topic";
        if(changeMode) {
            CancelHold();
            FlushComposer();
            composerMode=mode;
            restoringDraft=true;
            try {
                Draft.Text=mode switch { "chat"=>composerDraft.Chat,"topic"=>composerDraft.Topic,_=>"" };
                Draft.CaretIndex=Draft.Text.Length;
            } finally { restoringDraft=false; }
        }
        bool changed=!(chatQueue?.Queued??[]).SequenceEqual(state.ChatQueue?.Queued??[]);
        if(changed || chatQueue?.MessageId!=state.ChatQueue?.MessageId) CancelHold();
        chatQueue=state.ChatQueue;
        if(composerDraft.Parts.Count>0) {
            var committed=state.Posts.Where(p=>p.Author=="user" && p.ChatIds!=null)
                .SelectMany(p=>p.ChatIds!).ToHashSet();
            if(composerDraft.Parts.RemoveAll(p=>committed.Contains(p.Id))>0) {
                if(composerDraft.Editing!=null && committed.Contains(composerDraft.Editing)) composerDraft.Editing=null;
                changed=draftDirty=true;
                FlushComposer();
            }
        }
        if(switched || changeMode || changed || reset) ShowStaged();
    }
    private void ShowStaged()
    {
        CancelHold();
        StagedMessages.ItemsSource=composerDraft.Parts.Select(p=>new {
            p.Id,p.Text,Label=WaitingForSession(p.Id)?"排队中 · 等原会话空闲":Queued(p.Id)?"排队中 · 等本席答完":"未发送 · 仅自己可见",
            Actions=Shown(!readOnly && !Queued(p.Id)),Edit=p.Id==composerDraft.Editing?"取消编辑":"编辑"
        }).ToArray();
    }
    private void SaveStaged()
    {
        draftDirty=true;
        FlushComposer();
        ShowStaged();
        Buttons();
        Draft.Focus();
    }
    private void StageChat()
    {
        if(mode!="chat" || Draft.IsReadOnly || string.IsNullOrWhiteSpace(Draft.Text)) return;
        var parts=composerDraft.Parts;
        var index=parts.FindIndex(p=>p.Id==composerDraft.Editing);
        var waiting=Unsent().Where(p=>p.Id!=composerDraft.Editing).ToArray();
        if(waiting.Length>=64 || waiting.Sum(p=>p.Text.Length+1)+Draft.Text.Length>3500) {
            Status.Text="每批最多 64 条，合计 3500 字。请缩短消息或先发送上一批。";
            return;
        }
        var part=new ChatPart(Guid.NewGuid().ToString("N"),Draft.Text);
        if(index<0) parts.Add(part);
        else parts[index]=part;
        composerDraft.Editing=null;
        Draft.Clear();
        SaveStaged();
        // Follow a new chat bubble without moving the reader on edit, queue refresh or restore.
        if(index<0) Scroll.ScrollToEnd();
    }
    private void EditStaged(object sender,RoutedEventArgs e)
    {
        var id=(string)((Button)sender).Tag;
        if(readOnly || busy || Queued(id)) return;
        if(composerDraft.Editing==id) {
            composerDraft.Editing=null;
            Draft.Clear();
        } else {
            if(Draft.Text.Length!=0 || composerDraft.Editing!=null) {
                Status.Text="请先上屏或取消正在编辑的内容。";
                return;
            }
            composerDraft.Editing=id;
            Draft.Text=composerDraft.Parts.Single(p=>p.Id==id).Text;
            Draft.CaretIndex=Draft.Text.Length;
        }
        SaveStaged();
    }
    private void RemoveStaged(object sender,RoutedEventArgs e)
    {
        var id=(string)((Button)sender).Tag;
        if(readOnly || busy || Queued(id)) return;
        composerDraft.Parts.RemoveAll(p=>p.Id==id);
        if(composerDraft.Editing==id) { composerDraft.Editing=null; Draft.Clear(); }
        SaveStaged();
    }
    private bool ChatKey(KeyEventArgs e)
    {
        if(e.Key==Key.ImeProcessed || imeActive) { CancelHold(); return true; }
        if(e.Key!=Key.Enter || Keyboard.Modifiers!=ModifierKeys.None) {
            CancelHold();
            return false;
        }
        e.Handled=true;
        if(enterDown || e.IsRepeat) return true;
        enterDown=true;
        if(Draft.Text.Length>0) StageChat();
        else if(ChatHold.IsVisible && ChatHold.IsEnabled) BeginHold(false);
        return true;
    }
    private void BeginHold(bool mouse)
    {
        holdTicket=chatQueue?.MessageId;
        heldScope=HoldScope();
        mouseHold=mouse;
        holdStart=Environment.TickCount64;
        ChatAction.Text="松开取消";
        holdTimer.Start();
    }
    private string HoldScope()=>Fingerprint(new {
        peer,mode,Active,pending,readOnly,dispatchPaused,roster=chosen.Select(s=>new {s.Key,s.Route,s.ScopeStamp}),
        batch=Unsent().Select(p=>p.Id),quotes,Sequence.Text,history=History.SelectedIndex,
        total=TotalLimit.Text,perSeat=SeatLimit.Text,timeout=RoundLimit.SelectedIndex,
        continuation=Continue.IsChecked,Automatic,dynamicOrder=PauseEach.IsChecked,close=Closing.IsChecked,
        budget?.Id,budget?.Used,budget?.Deadline
    });
    private void CancelHold()
    {
        if(!holdTimer.IsEnabled) return;
        holdTimer.Stop();
        heldScope=null;
        mouseHold=false;
        if(ChatHold.IsMouseCaptured) ChatHold.ReleaseMouseCapture();
        ChatFill.ScaleX=0;
        UpdateHoldLabel();
    }
    private void UpdateHoldLabel()
    {
        if(holdTimer.IsEnabled) return;
        ChatAction.Text=NeedsMore?"长按续聊并附上":
            Active?(chatQueue?.MessageId==null?"等待本席答完":"长按排队"):$"长按发送 · {Unsent().Length} 条";
    }
    private async void HoldTick(object? sender,EventArgs e)
    {
        bool pressed=mouseHold?ChatHold.IsMouseCaptured && Mouse.LeftButton==MouseButtonState.Pressed:
            Draft.IsKeyboardFocused && Keyboard.IsKeyDown(Key.Enter) && Keyboard.Modifiers==ModifierKeys.None;
        if(mouseHold) pressed&=new Rect(ChatHold.RenderSize).Contains(Mouse.GetPosition(ChatHold));
        if(!pressed || !ChatHold.IsVisible || !ChatHold.IsEnabled || Window.GetWindow(this)?.IsActive!=true ||
            Review.IsVisible || imeActive || holdTicket!=chatQueue?.MessageId || Draft.Text.Length!=0) {
            CancelHold();
            return;
        }
        ChatFill.ScaleX=Math.Min(1,(Environment.TickCount64-holdStart)/(double)HoldMilliseconds);
        if(ChatFill.ScaleX<1) return;
        if(busy || heldScope!=HoldScope()) { CancelHold();return; }
        var batch=Unsent();
        var ticket=holdTicket;
        CancelHold();
        if(batch.Length==0) return;
        await Run(async()=>{
            if(Active) {
                var state=await Request(new {op="round.chatQueue",peer,messageId=ticket,continueId=budget?.Id,chat=batch});
                Render(state,false);
            } else if(NeedsMore) await PreviewAgain(batch);
            else await PreviewDiscussion(direct:true);
        });
    }
    private void ComposerButtons()
    {
        bool chat=mode=="chat" && peer!=null;
        bool staged=chat && composerDraft.Parts.Count>0;
        StagedPane.Visibility=Shown(staged);
        if(peer!=null) Empty.Visibility=Shown(!staged && Feed.Items.Count==0);
        Again.ToolTip="沿用原轮名单和时限，不附带未发送的消息。先预览，再确认。";
        if(!chat || readOnly) {
            ChatHold.Visibility=Visibility.Collapsed;
            Preview.ToolTip="Ctrl + Enter　只生成预览，发送需另行确认";
            return;
        }
        bool typed=Draft.Text.Length>0;
        int count=Unsent().Length;
        bool editable=!busy && client!=null;
        DraftHint.Text=composerDraft.Editing!=null?"正在编辑，回车保存修改":
            count==0?"想聊什么？回车上屏，Shift + 回车换行":
            NeedsMore?$"{count} 条未发送。长按回车附上这批并续聊，直接点再聊只续原话。":
            Active && chatQueue?.MessageId==null?$"{count} 条未发送。当前席答完后请核对。":
            $"长按回车发送 {count} 条，或继续补充…";
        if(typed || count>0 || budget?.Paused==null) {
            Preview.Visibility=Shown(typed || count==0 && !Active);
            Preview.Content=composerDraft.Editing==null?"上屏":"保存编辑";
            Preview.ToolTip="回车上屏，仅自己可见。清空输入框后长按回车发送。";
            Preview.IsEnabled=editable && !string.IsNullOrWhiteSpace(Draft.Text);
        }
        ChatHold.Visibility=Shown(!typed && count>0);
        ChatHold.IsEnabled=(editable || holdTimer.IsEnabled && Active && client!=null) && composerDraft.Editing==null &&
            (Active?chatQueue?.MessageId!=null && quotes.Count==0:!pending && !AutoScopeConflict);
        UpdateHoldLabel();
        if(waiting.Length>0) Tip.Text=count>0?$"另有 {count} 条未发送":"排队期间不占调用次数";
        else if(Active) Tip.Text=chatQueue?.MessageId!=null?
            (quotes.Count>0?"引用需先暂停核对":"补充排队，等本席答完"):count>0?$"{count} 条未发送，等本席答完":"等待本席答复";
        else if(!pending) Tip.Text=typed?"回车上屏，长按发送":count>0?"Ctrl + Enter 可先预览":"不会自动发送";
    }
}
