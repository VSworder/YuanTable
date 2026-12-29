using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Media;

namespace YuanTable;

public partial class RoundView
{
    internal record CardOption(string Text,bool Recommended);
    internal record CardQuestion(string Title,bool Multiple,CardOption[] Options);
    private record CardResume(int Calls,string[] Names,bool Queue);
    private record DiscussionCardState(string Id,string Kind,int Source,CardQuestion[] Questions,CardResume? Resume,
        string[]? Recipients=null);
    private DiscussionCardState? activeDiscussionCard;
    private bool manualDecision;
    private string? announcementToken;
    private int announcementSource;
    private (string? Table,int Number) preferredDecision;
    private ContentControl? activeCardHost;
    private readonly Dictionary<(string Desk,string Card,int Index),(int[] Picks,string Custom,bool Own)> cardInputs=[];

    private CooperationWindow.DecisionSource[] PlanDecisions()
    {
        var posts=Feed.Items.Cast<Post>().Where(p=>!p.Private && !p.Withdrawn).ToArray();
        var visible=posts.Select(p=>p.Number).ToHashSet();
        return posts.Where(p=>p.CanAnnounce==Visibility.Visible && !string.IsNullOrWhiteSpace(p.Text))
            .OrderByDescending(p=>preferredDecision==(peer,p.Number)).ThenByDescending(p=>p.Number)
            .Select(p=>new CooperationWindow.DecisionSource(p.Number,p.Text) {
                Sources=p.Sources?.Where(visible.Contains).ToArray()??[]
            }).ToArray();
    }

    // The agenda is the upper bound. A repeated chair and a seat which has
    // already answered this exact decision must never cost a second call.
    private string[] AnnouncementOrder(int source,string[]? recipients=null)
    {
        var order=(recipients??OrderKeys(false)).Distinct();
        if(source==0) return order.ToArray();
        var posts=Feed.Items.Cast<Post>();
        if(!posts.Any(p=>p.Number==source && p.CanAnnounce==Visibility.Visible))
            throw new InvalidOperationException("未找到原决定，请重新打开本桌。");
        var answered=posts.Where(p=>p.Kind=="decisionReply" && p.ReplyTo==source && !p.Withdrawn && !p.Private)
            .Select(p=>p.Author);
        return order.Except(answered).ToArray();
    }

    private async void AnnounceClicked(object sender,RoutedEventArgs e)
    {
        if(sender is not Button button || !Body.IsEnabled || busy || Active || pending || readOnly ||
            peer==null || mode=="execute" || activeDiscussionCard!=null || edit!=null) return;
        int source=button==Announce?0:button.Tag is int n && n>0?n:-1;
        if(source<0) return;
        if(source==0 && mode=="chat" && Draft.Text.Length>0) {
            if(composerDraft.Editing!=null) return;
            StageChat();
            if(Draft.Text.Length>0) return;
        }
        await Run(()=>PreviewAnnouncement(source));
    }

    private async Task PreviewAnnouncement(int source,string[]? recipients=null)
    {
        var order=AnnouncementOrder(source,recipients);
        if(order.Length==0) throw new InvalidOperationException("本次名单已全部回应这条决定。未再次发送。");
        if(!int.TryParse(TotalLimit.Text,out int limit) || !int.TryParse(SeatLimit.Text,out int perSeat))
            throw new InvalidOperationException("请在高级设置核对总次数和单席上限。");
        bool resume=Continue.IsChecked==true;
        int? continueId=resume?budget?.Id:null;
        if(resume && (budget==null || limit!=budget.Limit || perSeat!=budget.PerSeat))
            throw new InvalidOperationException("本轮次数已变化，请刷新。");
        int remaining=limit-(resume?budget!.Used:0);
        if(remaining<order.Length)
            throw new InvalidOperationException($"传达决定需 {order.Length} 次，剩 {remaining} 次。请调整参与名单或另开一轮，未发送。");
        var chat=source==0 && mode=="chat"?Unsent():null;
        var text=source==0 && mode=="topic"?Draft.Text:null;
        var data=await client!.SendAsync(new {op="round.preview",peer,announce=source,order,strategy="fixed",
            text,chat,quotes=source==0?quotes.ToArray():[],limit,perSeat,continueId,
            newChatRound=mode=="chat" && !resume,roundMinutes=resume?(int?)null:SelectedRoundMinutes});
        PrepareDiscussion(data,null,false,source,recipients);
    }

    private void UpdateDiscussionCard(bool enabled)
    {
        var card=activeDiscussionCard;
        bool visible=peer!=null && edit==null && !Active && !pending && (card!=null || manualDecision);
        if(activeCardHost!=null) {
            if(activeCardHost.Tag is not ValueTuple<string,string> key || key!=(peer,card?.Id)) {
                activeCardHost.Content=null;
                activeCardHost=null;
            } else activeCardHost.IsEnabled=enabled && visible && !readOnly;
        }
        // Receiving or closing a card need not change the numbered messages.
        // In that case WPF reuses the source row without raising Loaded again.
        Feed.LayoutUpdated-=LocatePendingCard;
        if(visible && card!=null && !readOnly && activeCardHost==null) {
            LocatePendingCard(null,EventArgs.Empty);
            if(activeCardHost==null) Feed.LayoutUpdated+=LocatePendingCard;
        }
        DiscussionCard.Visibility=Shown(visible);
        if(!visible) return;
        DiscussionCard.IsEnabled=enabled;
        DiscussionCard.Content=card==null?"待拍板　·　手写决定…":
            $"#{card.Source}　{(card.Kind=="ask"?"等你回答":"等你拍板")}　·　{card.Questions.Length} 题　›";
        DiscussionCard.ToolTip=card?.Questions.FirstOrDefault()?.Title??"选取发言出处，写下你的决定";
        if(card==null) return;
        Preview.IsEnabled=ChatHold.IsEnabled=MembersButton.IsEnabled=false;
        ChatMode.IsEnabled=TopicMode.IsEnabled=ExecuteMode.IsEnabled=false;
        PausedActions.Visibility=Visibility.Collapsed;
        AgainBar.Visibility=Visibility.Collapsed;
        Tip.Visibility=Visibility.Visible;
        Tip.Text="先处理问题，讨论计时已暂停";
    }

    private void LocatePendingCard(object? sender,EventArgs e)
    {
        Feed.LayoutUpdated-=LocatePendingCard;
        if(activeCardHost!=null || activeDiscussionCard is not { } card || peer==null || readOnly ||
           card.Source<1 || card.Source>Feed.Items.Count ||
           Feed.ItemContainerGenerator.ContainerFromIndex(card.Source-1) is not ContentPresenter row ||
           VisualTreeHelper.GetChildrenCount(row)==0 || row.ContentTemplate!=Feed.ItemTemplate) return;
        if(Feed.ItemTemplate.FindName("PostAction",row) is ContentControl {DataContext:Post p} host &&
           p.Number==card.Source) RenderPostAction(host);
    }

    private void DiscussionCardClicked(object sender,RoutedEventArgs e)=>OpenDiscussionCard();
    internal void OpenDiscussionCard()
    {
        if(Active || pending || peer==null || edit!=null) return;
        if(activeDiscussionCard is not { } card) {
            if(manualDecision) OpenWork("board");
            return;
        }
        if(readOnly) { JumpPost(card.Source); return; }
        var table=peer;
        Dispatcher.InvokeAsync(()=>{
            if(table!=peer || card.Id!=activeDiscussionCard?.Id) return;
            if(activeCardHost?.Content is Expander panel) {
                panel.IsExpanded=true;
                panel.UpdateLayout();
                panel.BringIntoView(new Rect(0,0,panel.ActualWidth,40));
                panel.Focus();
            } else JumpPost(card.Source);
        },System.Windows.Threading.DispatcherPriority.Loaded);
    }

    private void PostActionLoaded(object sender,RoutedEventArgs e)
    {
        var host=(ContentControl)sender;
        if(host.Content==null) RenderPostAction(host);
    }
    private void PostActionChanged(object sender,DependencyPropertyChangedEventArgs e)=>RenderPostAction((ContentControl)sender);
    private void RenderPostAction(ContentControl host)
    {
        host.Content=null;
        host.Tag=null;
        host.IsEnabled=true;
        if(host==activeCardHost) activeCardHost=null;
        if(peer==null || host.DataContext is not Post {Private:false,Withdrawn:false} source) return;
        string table=peer;
        if(source.CanAnnounce==Visibility.Visible) {
            var line=new DockPanel {Margin=new Thickness(0,7,0,2)};
            var start=new Button {Content="转入执行",Height=27,FontSize=12,Padding=new Thickness(9,0,9,0),
                ToolTip="保留原草稿，只带入决定，不会自动派发。"};
            start.SetBinding(IsEnabledProperty,new System.Windows.Data.Binding(nameof(IsEnabled)){Source=ExecuteMode});
            start.SetBinding(VisibilityProperty,new System.Windows.Data.Binding(nameof(Tag)){Source=Feed});
            start.Click+=async(_,_)=>{
                if(table!=peer || !ExecuteMode.IsEnabled || !Body.IsEnabled || readOnly || Active || pending ||
                   busy || edit!=null || activeDiscussionCard!=null || dispatchPaused ||
                   !Feed.Items.Contains(source)) return;
                await Run(()=>PrepareDecision(source.Number,source.Text));
            };
            DockPanel.SetDock(start,Dock.Right);
            line.Children.Add(start);
            line.Children.Add(new TextBlock {Text="已写入决定板",Foreground=(Brush)FindResource("Mint"),FontSize=12});
            host.Content=line;
            return;
        }
        if(activeDiscussionCard is not { } card || card.Source!=source.Number || readOnly || source.Author=="user") return;
        activeCardHost=host;
        host.Tag=(table,card.Id);
        host.IsEnabled=!busy && !Active && !pending && client!=null;
        host.Content=BuildDiscussionCard(card,source,table,host);
    }

    private Expander BuildDiscussionCard(DiscussionCardState card,Post source,string table,ContentControl host)
    {
        bool ask=card.Kind=="ask";
        var body=new StackPanel {Margin=new Thickness(12,2,12,12)};
        TextBlock Line(string text,string color="Ink",double size=14)=>new() {
            Text=text,TextWrapping=TextWrapping.Wrap,FontSize=size,Foreground=(Brush)FindResource(color),
            Margin=new Thickness(0,3,0,5)
        };
        var panel=new Expander {Header=Line($"#{source.Number}　{(ask?"请你回答":"请你拍板")} · 讨论计时暂停","Mint",14),
            HorizontalContentAlignment=HorizontalAlignment.Stretch,IsExpanded=true,
            Background=new SolidColorBrush(Color.FromRgb(26,43,46)),BorderBrush=(Brush)FindResource("Mint"),
            BorderThickness=new Thickness(3,0,0,0),Foreground=(Brush)FindResource("Ink"),
            Margin=new Thickness(0,10,0,0),Padding=new Thickness(8,5,8,5),Content=body};
        var footer=new StackPanel {Margin=new Thickness(0,12,0,0)};
        var form=new StackPanel();
        body.Children.Add(form);
        body.Children.Add(footer);
        var notice=Line(ask?"回答将记入本桌，后续按共享范围补收。不会写入决定板。":
            "将问题、选项和你的选择记入决定板。确认决定不会派发任务或批准操作。","Muted",13);
        var error=Line("");
        error.Foreground=Brushes.SandyBrown;
        error.Visibility=Visibility.Collapsed;
        var actions=new WrapPanel {HorizontalAlignment=HorizontalAlignment.Right};
        footer.Children.Add(notice);
        footer.Children.Add(error);
        footer.Children.Add(actions);
        void AddButton(string label,Action click,bool primary=false) {
            var button=new Button {Content=label,Margin=new Thickness(5,5,0,0),Padding=new Thickness(11,0,11,0)};
            if(primary) button.Style=(Style)FindResource("Primary");
            button.Click+=(_,_)=>click();
            actions.Children.Add(button);
        }
        var readers=new List<Func<object>>();
        foreach(var q in card.Questions) {
            int index=readers.Count+1;
            string group=Guid.NewGuid().ToString("N");
            var title=Line($"{index}. {q.Title}","Ink",16);
            title.Margin=new Thickness(0,14,8,6);
            form.Children.Add(title);
            if(q.Options.Length>0) form.Children.Add(Line(q.Multiple?"可多选，也可补充自定义回答":"单选，或填写自定义回答","Muted",12));
            var picks=new List<ToggleButton>();
            foreach(var option in q.Options) {
                ToggleButton toggle=q.Multiple?new CheckBox():new RadioButton {GroupName=group};
                toggle.Content=Line($"{(char)('A'+picks.Count)}　{option.Text}"+(option.Recommended?"　·　成员推荐":""),
                    option.Recommended?"Mint":"Ink");
                toggle.HorizontalContentAlignment=HorizontalAlignment.Stretch;
                toggle.VerticalContentAlignment=VerticalAlignment.Center;
                form.Children.Add(toggle);
                picks.Add(toggle);
            }
            RadioButton? own=null;
            var customHeader=new DockPanel {Margin=new Thickness(0,5,0,0)};
            var rewrite=new Button {Content="改写选中项",Visibility=Shown(picks.Count>0),FontSize=12,
                Height=26,Padding=new Thickness(8,0,8,0),IsEnabled=false};
            DockPanel.SetDock(rewrite,Dock.Right);
            customHeader.Children.Add(rewrite);
            foreach(var pick in picks) {
                pick.Checked+=(_,_)=>rewrite.IsEnabled=true;
                pick.Unchecked+=(_,_)=>rewrite.IsEnabled=picks.Any(p=>p.IsChecked==true);
            }
            if(!q.Multiple && picks.Count>0) {
                own=new RadioButton {GroupName=group,Content=Line("自定义回答"),VerticalContentAlignment=VerticalAlignment.Center};
                customHeader.Children.Add(own);
            } else customHeader.Children.Add(Line(picks.Count==0?"你的回答":"自定义补充","Muted",13));
            form.Children.Add(customHeader);
            var custom=new TextBox {MinHeight=46,MaxHeight=110,AcceptsReturn=true,TextWrapping=TextWrapping.Wrap,
                MaxLength=1200,VerticalScrollBarVisibility=ScrollBarVisibility.Auto,Padding=new Thickness(7),
                Background=(Brush)FindResource("Panel"),Foreground=(Brush)FindResource("Ink"),CaretBrush=Brushes.White};
            System.Windows.Automation.AutomationProperties.SetName(custom,$"第 {index} 题自定义回答");
            custom.TextChanged+=(_,_)=>{ if(own!=null && custom.Text.Length>0) own.IsChecked=true; };
            rewrite.Click+=(_,_)=>{
                var labels=q.Options.Where((_,i)=>picks[i].IsChecked==true).Select(o=>o.Text);
                var text=string.Join("、",labels.Append(custom.Text).Where(s=>s.Length>0));
                if(text.Length>custom.MaxLength) {
                    error.Text="请精简自定义回答，再改写所选内容。";
                    error.Visibility=Visibility.Visible;
                    return;
                }
                foreach(var pick in picks) pick.IsChecked=false;
                custom.Text=text;
                if(own!=null) own.IsChecked=true;
                custom.Focus();
                custom.CaretIndex=custom.Text.Length;
            };
            form.Children.Add(custom);
            var key=(table,card.Id,index);
            if(cardInputs.TryGetValue(key,out var saved)) {
                custom.Text=saved.Custom;
                for(int i=0;i<picks.Count;i++) picks[i].IsChecked=saved.Picks.Contains(i);
                if(own!=null) own.IsChecked=saved.Own;
            }
            void Store(object? sender,RoutedEventArgs e) {
                if(table==peer && activeCardHost==host && activeDiscussionCard?.Id==card.Id)
                    cardInputs[key]=(Enumerable.Range(0,picks.Count).Where(i=>picks[i].IsChecked==true).ToArray(),
                        custom.Text,own?.IsChecked==true);
            }
            foreach(var pick in picks) { pick.Checked+=Store; pick.Unchecked+=Store; }
            if(own!=null) own.Checked+=Store;
            custom.TextChanged+=Store;
            readers.Add(()=>{
                var selected=Enumerable.Range(0,picks.Count).Where(i=>picks[i].IsChecked==true).ToArray();
                var text=own?.IsChecked==false?"":custom.Text.Trim();
                if(selected.Length==0 && text.Length==0) throw new InvalidOperationException($"请回答第 {index} 题。");
                return new {picks=selected,custom=text};
            });
        }
        void Submit(bool skip,bool advance) {
            if(activeCardHost!=host || peer!=table || !Body.IsEnabled || busy || Active || pending || readOnly ||
               edit!=null || activeDiscussionCard?.Id!=card.Id || !Feed.Items.Contains(source)) return;
            if(advance && (dispatchPaused || card.Resume==null || activeDiscussionCard.Resume==null ||
                Fingerprint(card.Resume)!=Fingerprint(activeDiscussionCard.Resume))) {
                Status.Text="续聊范围已变化，请重新核对。";return;
            }
            _=Run(async()=>{
                try {
                    var answers=skip?null:readers.Select(read=>read()).ToArray();
                    var accepted=await Request(new {op="round.card",peer=table,cardId=card.Id,
                        action=skip?"skip":"submit",answers,advance});
                    if(peer!=table || accepted.Peer!=table || client==null) return;
                    for(int i=1;i<=readers.Count;i++) cardInputs.Remove((table,card.Id,i));
                    Render(accepted,true);
                    if(!accepted.Active) ConfigureAgenda(budget?.Paused!=null,true);
                    FocusComposer();
                } catch(Exception e) {
                    error.Text=Status.Text=e.Message;
                    error.Visibility=Visibility.Visible;
                }
            });
        }
        AddButton("稍后处理",()=>panel.IsExpanded=false);
        AddButton(ask?"跳过问题":"暂不决定，回到讨论",()=>Submit(true,false));
        AddButton(ask?"仅记录回答":"确认决定",()=>Submit(false,false),card.Resume==null);
        if(ask && card.Resume is { } resume) {
            notice.Text+=$" 继续将按原范围发给 {string.Join("、",resume.Names)}，最多 {resume.Calls} 次。"+
                (resume.Queue?" 原会话队列沿用原生权限，入队无法撤回。":"");
            AddButton("回答并继续",()=>Submit(false,true),true);
        }
        return panel;
    }

    private async Task PrepareDecision(int number,string text)
    {
        var table=peer;
        await ChangeModeAsync("execute");
        if(peer!=table || mode!="execute") return;
        var decision=PlanDecisions().FirstOrDefault(d=>d.Number==number && d.Text==text);
        if(decision==null) {
            Status.Text="未能核对本桌决定，请回到决定板检查。未更改草稿。";
            return;
        }
        preferredDecision=(peer,number);
        if(planSummary!=null) {
            Status.Text=$"本桌已有计划，已保留草稿。请打开「协作计划」查看，决定 #{number} 仍在决定板。";
            return;
        }
        ActivateQuickOrders();
        if(QuickLocked || QuickInput.Text.Length>0 || QuickReferencesSelected().Length>0) {
            Status.Text=$"已保留当前执行草稿。可在「协作计划」的总目标旁选取决定 #{number}。";
            return;
        }
        // A leading @ inside a member proposal must never pick a recipient.
        string goal=$"落实决定 #{number}　"+text;
        if(goal.Length<=1200) QuickInput.Text=goal;
        else {
            QuickInput.Text=$"落实决定 #{number}，请按所附决定拟定方案。";
            SelectReferences([number]);
        }
        Status.Text=$"已带入决定 #{number}，尚未派发。也可在「协作计划」的总目标旁选取这条决定。";
        QuickInput.Focus();
    }
}
