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
    private record DiscussionCardState(string Id,string Kind,int Source,CardQuestion[] Questions,CardResume? Resume);
    private DiscussionCardState? activeDiscussionCard;
    private bool manualDecision;

    private void UpdateDiscussionCard(bool enabled)
    {
        var card=activeDiscussionCard;
        bool visible=peer!=null && edit==null && !Active && !pending && (card!=null || manualDecision);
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
        Tip.Text="先处理上方问题，讨论计时已暂停";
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
        _=Run(()=>ShowDiscussionCard(card));
    }

    private async Task ShowDiscussionCard(DiscussionCardState card)
    {
        var table=peer;
        var source=Feed.Items.Cast<Post>().FirstOrDefault(p=>p.Number==card.Source && !p.Private && !p.Withdrawn);
        if(source==null) throw new InvalidOperationException("暂时无法核对提问来源，请重新打开本桌。");
        bool ask=card.Kind=="ask",sending=false;
        string? next=null;
        State? accepted=null;
        var body=new DockPanel {Margin=new Thickness(22)};
        var area=SystemParameters.WorkArea;
        var dialog=new Window {
            Owner=Window.GetWindow(this),WindowStartupLocation=WindowStartupLocation.CenterOwner,
            Width=Math.Min(680,area.Width-32),MaxHeight=Math.Min(820,area.Height-40),
            SizeToContent=SizeToContent.Height,ShowInTaskbar=false,Title=deskTitle+" · "+(ask?"回答问题":"确认决定"),
            Background=(Brush)FindResource("Panel"),Foreground=(Brush)FindResource("Ink"),
            FontFamily=FontFamily,FontSize=14,Content=body
        };
        dialog.Closing+=(_,e)=>e.Cancel=sending;
        TextBlock Line(string text,string color="Ink",double size=14)=>new() {
            Text=text,TextWrapping=TextWrapping.Wrap,FontSize=size,Foreground=(Brush)FindResource(color),
            Margin=new Thickness(0,3,0,5)
        };
        var heading=Line($"#{source.Number}　{source.Speaker}　·　{(ask?"请你补充":"请你拍板")}","Mint",17);
        DockPanel.SetDock(heading,Dock.Top);
        body.Children.Add(heading);
        var footer=new StackPanel {Margin=new Thickness(0,12,0,0)};
        DockPanel.SetDock(footer,Dock.Bottom);
        body.Children.Add(footer);
        var form=new StackPanel();
        body.Children.Add(new ScrollViewer {Content=form,VerticalScrollBarVisibility=ScrollBarVisibility.Auto});
        form.Children.Add(new Expander {Header="展开提问原话",Content=Line(source.Text,"Muted",13),
            Foreground=(Brush)FindResource("Ink"),HorizontalContentAlignment=HorizontalAlignment.Stretch});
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
            string group=card.Id+"-"+index;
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
            readers.Add(()=>{
                var selected=Enumerable.Range(0,picks.Count).Where(i=>picks[i].IsChecked==true).ToArray();
                var text=own?.IsChecked==false?"":custom.Text.Trim();
                if(selected.Length==0 && text.Length==0) throw new InvalidOperationException($"请回答第 {index} 题。");
                return new {picks=selected,custom=text};
            });
        }
        void Finish(string? destination) { next=destination; dialog.Close(); }
        async void Submit(bool skip,bool advance) {
            if(sending || accepted!=null || activeDiscussionCard?.Id!=card.Id || peer!=table) return;
            try {
                var answers=skip?null:readers.Select(read=>read()).ToArray();
                sending=true;
                body.IsEnabled=false;
                accepted=await Request(new {op="round.card",peer=table,cardId=card.Id,
                    action=skip?"skip":"submit",answers,advance});
            } catch(Exception e) {
                error.Text=e.Message;
                error.Visibility=Visibility.Visible;
                return;
            } finally {
                sending=false;
                body.IsEnabled=true;
            }
            if(skip || ask) { Finish(null); return; }
            actions.Children.Clear();
            form.Children.Clear();
            error.Visibility=Visibility.Collapsed;
            heading.Text="已写入决定板";
            form.Children.Add(Line(accepted.Posts.Last().Text));
            notice.Text="转入执行只会准备可编辑的目标，发送前仍需核对。";
            AddButton("返回闲聊",()=>Finish("chat"));
            AddButton("继续讨论",()=>Finish("topic"));
            AddButton("转入执行",()=>Finish("execute"),true);
        }
        AddButton("稍后处理",()=>Finish(null));
        AddButton(ask?"跳过问题":"暂不决定，回到讨论",()=>Submit(true,false));
        AddButton(ask?"仅记录回答":"确认决定",()=>Submit(false,false),card.Resume==null);
        if(ask && card.Resume is { } resume) {
            notice.Text+=$" 继续将按原范围发给 {string.Join("、",resume.Names)}，最多 {resume.Calls} 次。"+
                (resume.Queue?" 原会话队列沿用原生权限，入队无法撤回。":"");
            AddButton("回答并继续",()=>Submit(false,true),true);
        }
        dialog.ShowDialog();
        if(accepted==null) return;
        Render(accepted,true);
        if(!accepted.Active) ConfigureAgenda(budget?.Paused!=null,true);
        if(next=="execute") {
            var result=accepted.Posts.Last();
            await PrepareDecision(result.Number,result.Text);
        } else if(next!=null) await ChangeModeAsync(next);
        FocusComposer();
    }

    private async Task PrepareDecision(int number,string text)
    {
        await ChangeModeAsync("execute");
        ActivateQuickOrders();
        if(QuickLocked || QuickInput.Text.Length>0 || QuickReferencesSelected().Length>0) {
            Status.Text="保留了当前执行草稿。清空后可从决定板重新带入目标。";
            return;
        }
        // A leading @ inside a member proposal must never pick a recipient.
        string goal=$"落实决定 #{number}　"+text;
        if(goal.Length<=1200) QuickInput.Text=goal;
        else {
            QuickInput.Text=$"落实决定 #{number}，请按所附决定拟定方案。";
            SelectReferences([number]);
        }
        Status.Text=$"已带入决定 #{number}。可编辑目标并点名，或先协商分工。尚未派发。";
        QuickInput.Focus();
    }
}
