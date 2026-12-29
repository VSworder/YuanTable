using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;

namespace YuanTable;

public partial class ChatView : UserControl
{
    private record Room(string Id, string Name, string? Direct, string? Snippet, int Active, long Updated);
    private record Person(string Id, string Name, string Tags, string Persona, string Engine, string Model,
        string Effort, int Guest, string? State, string? Session, string? Cwd, string? Source)
    {
        public string EngineName => Engine=="demo" ? "本地模拟" : "Claude Code · "+(Model==""?"默认模型":Model)
            + (Effort==""?"":" / "+Effort);
        public string Label => State switch { "paused"=>"已暂停", "uncertain"=>"待核实", _=>Guest==1?"临时一轮":"可接话" };
    }
    private record Post(long Id,string? Author,string Name,string Body,long At,string? Quoted,string QuotedName,string? Actual);
    private record Topic(long Id,int Calls,int Replies,string Reason);
    private record Turn(string State,string Detail,string Name);
    private record Limits(int Calls,int Replies,int Seconds);
    private record Snapshot(Room[] Rooms,Person[] People,string? Room,Person[] Members,
        Post[] Posts,bool More,Topic? Topic,Turn[] Turns,Limits Limits,bool Cc);
    private record Page(Post[] Posts,bool More);
    private record Entry(string Id,string Title,string Info,string Initial,string Tile,string Tint,
        long Updated=0,string? Meta=null,bool Pending=false);
    private RecentTable[] tables=[];
    private string? returnPeer;
    internal event Action<string>? TableSelected;
    internal event Action? CaptionChanged;
    internal string Caption => BookPage.Visibility==Visibility.Visible?"通讯录":home || current==null ? Section.Text :
        current.Name + " · " + (current.Direct==null ? "群聊" : "私聊");
    private record DraftState(string Text,Post? Quote,string? Recipient,int Mode);
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private static readonly string[] Levels = ["引擎默认","low","medium","high","xhigh","max"];
    private const string Share = "入桌时不发送资料。接话时可见本桌名称、在桌称呼、加入后的近期公开发言和可见引文。不会附带私聊、其他桌历史或文件。";
    private readonly Dictionary<string,DraftState> drafts = new();
    private readonly List<Post> visiblePosts = new();
    private CoreClient? client;
    private Snapshot? data;
    private Room? current;
    private Post? quote;
    private Person? promoting;
    private string action="", operationRoom="";
    private string?[] recipients = [];
    private bool contacts, home=true, rendering, dirty, refreshing, showRoster=true;
    internal bool Busy { get; private set; }
    internal bool HasActive => data?.Rooms.Any(r=>r.Active!=0)==true;

    // Both views use the same navigation surface, retaining the existing
    // routes and enablement checks in the owner of each page.
    internal Button Messages=>Rail.Messages;
    internal Button Contacts=>Rail.Contacts;
    internal Button AddressBook=>Rail.AddressBook;
    internal Button Access=>Rail.Access;
    internal Button GlobalDesk=>Rail.GlobalDesk;
    internal Button OpenExamples=>Rail.OpenExamples;
    internal Button Retry=>Rail.Retry;
    private TextBlock Online=>Rail.Online;

    public ChatView()
    {
        InitializeComponent();
        Contacts.Visibility=OpenExamples.Visibility=Visibility.Visible;
        Messages.Click+=Navigate;
        Contacts.Click+=Navigate;
        OpenExamples.Click+=ExamplesClicked;
        Engine.ItemsSource = new[]{"本地模拟 · 不联网","Claude Code · 使用本机配置"};
        Engine.SelectedIndex = 0;
        Effort.ItemsSource = Levels;
        Mode.ItemsSource = new[]{"自然接话","仅点名"};
        Mode.SelectedIndex = 0;
        ShowSection();
        Enable();
    }

    internal async Task ConnectAsync(CoreClient connection, string dir)
    {
        client=connection;
        ErrorPanel.Visibility=Visibility.Collapsed;
        Location.ToolTip=Online.ToolTip=Location.Text+"\n"+dir;
        connection.ChatChanged += () => Dispatcher.InvokeAsync(() => {
            if (client!=connection) return;
            dirty=true;
            _ = RefreshAsync();
        });
        await LoadTablesAsync(connection);
        await LoadAsync(current?.Id);
        Enable();
    }

    private async Task LoadTablesAsync(CoreClient source)
    {
        var result=await source.SendAsync(new {op="round.recent"});
        if(client==source) tables=RecentTable.Read(result,source.DataDirectory,markDrafts:true);
    }
    internal Task ReturnToMessagesAsync()=>RunAsync(async source=>{
        if(contacts) Filter.Clear();
        contacts=false;
        home=true;
        await LoadTablesAsync(source);
        ShowSection();
        if(returnPeer!=null && Entries.Items.Cast<Entry>().FirstOrDefault(e=>e.Id==returnPeer) is { } row)
            Entries.ScrollIntoView(row);
        returnPeer=null;
    });

    internal void Disconnect(string message)
    {
        client=null;
        if(BookPage.Visibility==Visibility.Visible) ShowSection();
        Error(message);
        Enable();
    }

    private static Visibility Show(bool condition) => condition ? Visibility.Visible : Visibility.Collapsed;
    private void Enable()
    {
        bool online=client!=null;
        Retry.Visibility=Show(!online);
        Online.Visibility=Show(online);
        Access.IsEnabled=OpenRounds.IsEnabled=StartRound.IsEnabled=ResumeTable.IsEnabled=Save.IsEnabled=online && !Busy;
        New.IsEnabled=AddPerson.IsEnabled=OpenExamples.IsEnabled=Example.IsEnabled=Workbench.IsEnabled=online && !Busy;
        GlobalDesk.IsEnabled=AddressBook.IsEnabled=BookPage.IsEnabled=online && !Busy;
        Messages.IsEnabled=Contacts.IsEnabled=!Busy;
        Entries.IsEnabled=Conversation.IsEnabled=CloseEditor.IsEnabled=online && !Busy;
        Send.IsEnabled=online && !Busy && !string.IsNullOrWhiteSpace(Draft.Text);
    }
    private void Error(string message)
    {
        if (BookPage.Visibility==Visibility.Visible) BookNotice.Text=message;
        else if (Editor.Visibility==Visibility.Visible) Warning.Text=message;
        else { ErrorText.Text=message; ErrorPanel.Visibility=Visibility.Visible; }
    }
    private void DismissError(object sender,RoutedEventArgs e) => ErrorPanel.Visibility=Visibility.Collapsed;

    private async Task LoadAsync(string? room)
    {
        var source=client!;
        var result=await source.SendAsync(new {op="chat.snapshot",room});
        if (client!=source) return;
        var state=result.Deserialize<Snapshot>(Json) ?? throw new IOException("缺少聊天快照");
        Render(state);
    }
    private async Task RefreshAsync()
    {
        if (refreshing || Busy || client==null) return;
        refreshing=true;
        try {
            while (dirty && !Busy && client!=null) {
                dirty=false;
                await LoadAsync(current?.Id);
            }
        }
        catch(Exception ex) { Error(ex.Message); }
        finally { refreshing=false; }
    }

    private async Task RunAsync(Func<CoreClient,Task> work)
    {
        if (Busy || client==null) return;
        Busy=true;
        Enable();
        ErrorPanel.Visibility=Visibility.Collapsed;
        Warning.Text="";
        try { await work(client); }
        catch (Exception ex) { Error(ex.Message); }
        finally { Busy=false; Enable(); _=RefreshAsync(); }
    }
    private Task ChangeAsync(object command) => RunAsync(async c=>{
        var reply=await c.SendAsync(command);
        Editor.Visibility=Visibility.Collapsed;
        home=false;
        contacts=false;
        Filter.Clear();
        ShowSection();
        await LoadAsync(reply.GetProperty("room").GetString());
    });

    private void Render(Snapshot state)
    {
        rendering=true;
        try {
            bool switched=current?.Id!=state.Room;
            bool bottom=switched || Scroll.ScrollableHeight-Scroll.VerticalOffset<40;
            string? selected=Recipient.SelectedIndex>=0 ? recipients[Recipient.SelectedIndex] : null;
            if (switched && current!=null) drafts[current.Id]=new(Draft.Text,quote,selected,Mode.SelectedIndex);
            data=state;
            current=state.Rooms.FirstOrDefault(r=>r.Id==state.Room);
            RenderEntries();
            if (current==null) return;
            bool group=current.Direct==null;
            Title.Text=current.Name;
            Subtitle.Text=(group?"群聊":"私聊")+"   /   "+(state.Members.Any(m=>m.Engine=="cc") ?
                "含真实引擎 · 发送前核对范围" : state.Members.Length>0?"本地模拟 · 不消耗额度":"等待邀请成员");
            Invite.Visibility=Guest.Visibility=Mode.Visibility=Recipient.Visibility=Show(group);
            ShowSeats.Content=group?"成员  "+state.Members.Length:"成员资料";
            RosterTitle.Text=group?"群聊成员":"个人资料";
            SeatList.Children.Clear();
            foreach (var member in state.Members) AddSeat(member,group);
            Empty.Visibility=Show(state.Posts.Length==0);
            Empty.Text=state.Members.Length==0?"点右上角「邀请」，选择群聊成员。":group?
                "直接说话，或用 @名字 指定接话者。":"这里的对话独立保存，其他圆桌看不到。";
            if (switched) {
                var saved=drafts.GetValueOrDefault(current.Id);
                Draft.Text=saved?.Text ?? "";
                quote=saved?.Quote;
                selected=saved?.Recipient;
                Mode.SelectedIndex=saved?.Mode??0;
                RenderQuote();
            }
            var active=state.Members.Where(m=>m.State=="active").ToArray();
            var ids=new List<string?>{null,"all"};
            var options=new List<string>{"自动选择","@全体"};
            foreach(var p in active) { ids.Add(p.Id); options.Add("@"+p.Name); }
            if (selected!=null && !ids.Contains(selected)) {
                ids.Add(selected);
                options.Add("原接话者不可用");
            }
            recipients=ids.ToArray();
            Recipient.ItemsSource=options;
            Recipient.SelectedIndex=ids.IndexOf(selected);
            if (switched || state.Posts.LastOrDefault()?.Id!=visiblePosts.LastOrDefault()?.Id) {
                if (switched || visiblePosts.Count==0 || state.Posts.FirstOrDefault()?.Id>visiblePosts[^1].Id) {
                    visiblePosts.Clear();
                    Earlier.Visibility=Show(state.More);
                }
                long last=visiblePosts.LastOrDefault()?.Id??0;
                visiblePosts.AddRange(state.Posts.Where(p=>p.Id>last));
                Feed.ItemsSource=visiblePosts.Select(Row).ToArray();
                if (bottom) Scroll.ScrollToEnd();
            }
            var t=state.Topic;
            Stop.Visibility=Show(t?.Reason=="");
            var limits=state.Limits;
            var activity=state.Turns.Where(t=>t.State is "running" or "queued" or "uncertain" or "failed")
                .Select(t=>t.Name+" "+(t.State switch{"running"=>"正在接话","queued"=>"排队中",_=>t.Detail}));
            string totals=t==null ? $"每次最多 {limits.Replies} 条发言 · {limits.Calls} 次调用 · {limits.Seconds} 秒"
                : $"发言 {t.Replies}/{limits.Replies}    调用 {t.Calls}/{limits.Calls}";
            Status.Text=string.Join("   ·   ",activity.Append(t?.Reason).Append(totals).Where(s=>!string.IsNullOrEmpty(s)));
            Status.Foreground=(Brush)FindResource(state.Turns.Any(t=>t.State is "uncertain" or "failed")?"Ink":t?.Reason==""?"Mint":"Muted");
        } finally { rendering=false; }
    }

    private record MessageRow(long Id,string Title,string Initial,string Tile,string Tint,string Body,string Time,
        string Quote,Visibility HasQuote);

    private static Entry Card(string id,string name,string info,bool group=false,bool self=false)
    {
        var (tile,tint)=group?("#224846","#6DDED4"):self?("#24403C","#6EDACE"):((name[0]+name[^1])%3) switch {
            0=>("#3F354B","#D7B4F5"), 1=>("#263C53","#98C9FF"), _=>("#483B2B","#F0C48A") };
        return new Entry(id,name,info,group?"#":System.Globalization.StringInfo.GetNextTextElement(name),tile,tint);
    }
    private static string Short(string? text) => (text??"").Replace('\r',' ').Replace('\n',' ');
    private static MessageRow Row(Post p)
    {
        var card=Card("",p.Name,"",self:p.Author==null);
        var at=DateTimeOffset.FromUnixTimeMilliseconds(p.At).LocalDateTime;
        string time=at.ToString(at.Date==DateTime.Today?"HH:mm":"MM/dd HH:mm")+(p.Actual!=null?"   ·   "+p.Actual:"");
        return new(p.Id,p.Name,card.Initial,card.Tile,card.Tint,p.Body,time,p.QuotedName+"  "+Short(p.Quoted),Show(p.Quoted!=null));
    }
    private void ShowSection()
    {
        ShowAddressBook(false);
        Section.Text=contacts?"私聊群聊":"消息";
        SearchHint.Text=contacts?"搜索成员或标签":"搜索圆桌、议题或聊天";
        ContactActions.Visibility=Show(contacts);
        RenderEntries();
    }
    private void ShowHome()
    {
        bool welcome=home || current==null;
        Welcome.Visibility=Show(welcome);
        Conversation.Visibility=Show(!welcome);
        OpenRounds.Visibility=Show(!welcome);
        CaptionChanged?.Invoke();
        if(!welcome) return;
        var recent=contacts?null:tables.FirstOrDefault(t=>Matches(TableCard(t),Filter.Text.Trim()));
        bool searching=!contacts && !string.IsNullOrWhiteSpace(Filter.Text);
        RoundActions.Visibility=Show(!contacts);
        RecentLabel.Text=searching?"匹配的圆桌":"最近的圆桌";
        ResumeTable.Tag=recent?.Peer;
        RecentLabel.Visibility=ResumeTable.Visibility=Show(recent!=null);
        WelcomeTitle.Text=recent?.Title??(contacts?"私聊群聊":searching?"没有匹配的圆桌":"从一句话开始");
        WelcomeTitle.ToolTip=recent?.Title;
        WelcomeHint.Text=contacts?"选择成员开始私聊，或在左下角新建成员和群聊。":
            searching?"试试其他桌名或议题关键词。":
            "从通讯录邀请成员，或直接选两条原会话。建桌不消耗额度。\n纯讨论无需执行钩子。反重力桌面接续需在「本机接入」单独启用组件。";
        WelcomeHint.Foreground=(Brush)FindResource("Muted");
        StartRound.Style=(Style)FindResource(recent==null?"Primary":typeof(Button));
        if(recent==null) return;
        var row=TableCard(recent);
        WelcomeHint.Text=row.Meta;
        if(row.Pending) WelcomeHint.Foreground=Brushes.SandyBrown;
        ResumeTable.Content=row.Pending || recent.Status=="新建"?"进入圆桌":"继续圆桌";
    }
    private static Entry TableCard(RecentTable table)
    {
        string time=table.Updated>0?DateTimeOffset.FromUnixTimeMilliseconds(table.Updated).LocalDateTime.ToString("MM/dd HH:mm"):"";
        string meta=(table.HasDraft?"草稿 · ":"")+$"{table.Detail}  "+(table.Badge.Length>0?table.Badge:time);
        return new(table.Peer,table.Title,table.Snippet==""?"还没有议题":Short(table.Snippet),
            table.Initial,"#164947","#7FE9DC",table.Updated,meta,table.Urgent);
    }
    private static bool Matches(Entry entry,string query)=>
        (entry.Title+" "+entry.Info+" "+entry.Meta).Contains(query,StringComparison.OrdinalIgnoreCase);
    internal void UpdateTables(RecentTable[] rows)
    {
        tables=rows;
        if(Visibility==Visibility.Visible && !contacts) RenderEntries();
    }
    private void RenderEntries()
    {
        ShowHome();
        if (data==null) return;
        bool before=rendering;
        rendering=true;
        var pinned=tables.Where(t=>t.Pinned).Select(t=>t.Peer).ToHashSet();
        var rows=contacts?data.People.Select(p=>Card(p.Id,p.Name,p.Tags==""?p.EngineName:p.Tags)):
            data.Rooms.Select(r=>Card(r.Id,r.Name,(r.Active!=0?"接话中 · ":"")+Short(r.Snippet??(r.Direct==null?"群聊":"私聊")),r.Direct==null)
                with {Updated=r.Updated}).Concat(tables.Select(TableCard))
                .OrderByDescending(r=>pinned.Contains(r.Id)).ThenByDescending(r=>r.Updated);
        string query=Filter.Text.Trim();
        var list=rows.Where(r=>Matches(r,query)).ToArray();
        if(!Entries.Items.Cast<Entry>().SequenceEqual(list)) Entries.ItemsSource=list;
        Entries.SelectedItem=home?null:list.FirstOrDefault(e=>e.Id==(contacts?current?.Direct:current?.Id));
        FilterBar.Visibility=Show(query.Length>0 || list.Length>0);
        EmptyList.Visibility=Show(list.Length==0);
        EmptyList.Text=query.Length>0?"没有匹配的结果":contacts?"还没有成员":"建好圆桌后，可以在这里继续。";
        rendering=before;
    }
    private void Filtered(object sender,TextChangedEventArgs e) {
        SearchHint.Visibility=Show(Filter.Text=="");
        ClearFilter.Visibility=Show(Filter.Text!="");
        RenderEntries();
    }
    private void ClearFilterClicked(object sender,RoutedEventArgs e) {
        Filter.Clear();
        Filter.Focus();
    }
    private void Navigate(object sender,RoutedEventArgs e) {
        home=true;
        contacts=sender==Contacts;
        Filter.Clear();
        ShowSection();
    }
    private void OpenTable(string peer)
    {
        returnPeer=peer;
        TableSelected?.Invoke(peer);
    }
    private void ResumeClicked(object sender,RoutedEventArgs e)
    {
        if(ResumeTable.Tag is string peer && !contacts && home && tables.Any(t=>t.Peer==peer)) OpenTable(peer);
    }
    private async void Selected(object sender,SelectionChangedEventArgs e)
    {
        if (rendering || data==null || Entries.SelectedItem is not Entry row) return;
        if (row.Meta!=null) {
            Entries.SelectedItem=null;
            OpenTable(row.Id);
            return;
        }
        var id=contacts?data.Rooms.Single(r=>r.Direct==row.Id).Id:row.Id;
        home=false;
        if (id!=current?.Id) await RunAsync(_=>LoadAsync(id));
        else ShowHome();
    }

    private void SeatsClicked(object sender,RoutedEventArgs e)
    {
        showRoster=!showRoster;
        Roster.Visibility=Show(showRoster);
    }
    private void SizeAdjusted(object sender,SizeChangedEventArgs e)
    {
        if (e.WidthChanged && (e.PreviousSize.Width<1050)!=(e.NewSize.Width<1050) || e.PreviousSize.Width==0) {
            showRoster=ActualWidth>=1050;
            Roster.Visibility=Show(showRoster);
        }
    }

    private bool Confirm(string body) =>
        MessageBox.Show(Window.GetWindow(this),body,"核对本次操作",MessageBoxButton.YesNo,MessageBoxImage.Question,
            MessageBoxResult.No)==MessageBoxResult.Yes;
    private void AddSeat(Person m,bool group)
    {
        var panel=new StackPanel();
        SeatList.Children.Add(new Border { Child=panel,Margin=new Thickness(0,0,0,14),Padding=new Thickness(0,0,0,12),
            BorderBrush=(Brush)FindResource("Stroke"),BorderThickness=new Thickness(0,0,0,1) });
        var card=Card(m.Id,m.Name,m.Tags);
        var name=new DockPanel();
        name.Children.Add(new TextBlock{Text=m.Label,FontSize=11,Foreground=(Brush)FindResource(m.State=="active"?"Mint":"Muted"),
            VerticalAlignment=VerticalAlignment.Center,Margin=new Thickness(6,0,0,0)});
        DockPanel.SetDock(name.Children[0], Dock.Right);
        name.Children.Add(new TextBlock{Text=m.Name,FontSize=14,FontWeight=FontWeights.SemiBold,TextTrimming=TextTrimming.CharacterEllipsis,
            Foreground=(Brush)new BrushConverter().ConvertFromString(card.Tint)!,ToolTip=m.Name});
        panel.Children.Add(name);
        void Line(string text) {
            if (text=="") return;
            panel.Children.Add(new TextBlock{ Text=text,FontSize=12,TextWrapping=TextWrapping.Wrap,
                Foreground=(Brush)FindResource("Muted"),Margin=new Thickness(0,6,0,0)});
        }
        Line(m.Tags);
        Line(m.EngineName);
        if (!group) Line(m.Persona);
        if (m.State=="uncertain") Line("原会话待核实，已隔离\n"+m.Session);
        panel.ToolTip=m.Persona+"\n"+m.Cwd+"\n"+m.Session;
        var actions=new WrapPanel{Margin=new Thickness(-6,7,0,0)};
        panel.Children.Add(actions);
        void Action(string label,RoutedEventHandler handler) {
            var button=new Button{Content=label,Style=(Style)FindResource("Flat"),FontSize=12,Height=25};
            button.Click+=handler;
            actions.Children.Add(button);
        }
        if (group && m.State=="active") Action("点名",(_,_)=>{
            Recipient.SelectedIndex=Array.IndexOf(recipients,m.Id);
            Draft.Focus();
        });
        if (m.State=="uncertain" && m.Guest==0) Action("另开会话",async (_,_)=>{
            if (Confirm("已核对原会话状态？新会话不携带历史，原调用可能已消耗额度，不会自动重发。"))
                await ChangeAsync(new{op="chat.reset",room=current!.Id,member=m.Id,approved=true});
        });
        if (!group) return;
        if (m.State!="uncertain") Action(m.State=="active"?"暂停":"恢复",async (_,_)=>{
            await ChangeAsync(new{op="chat.seat",room=current!.Id,member=m.Id,state=m.State=="active"?"paused":"active"});
        });
        Action("移除",async (_,_)=>{
            if (Confirm($"从「{current!.Name}」移除 {m.Name}？将停止调度，保留过往发言。已经提供的内容无法收回。"))
                await ChangeAsync(new{op="chat.seat",room=current.Id,member=m.Id,state="removed"});
        });
        if (m.Guest==1 && m.State!="uncertain") Action("转为正式成员",(_,_)=>OpenForm("promote",m));
    }

    private void OpenForm(string kind,Person? source=null)
    {
        action=kind;
        promoting=source;
        operationRoom=current?.Id??"";
        bool guest=kind=="guest",room=kind=="room",invite=kind=="invite",promote=kind=="promote";
        Warning.Text="";
        Nickname.Clear();
        Tags.Clear();
        Persona.Clear();
        Model.Clear();
        Session.Clear();
        Workspace.Clear();
        Nickname.MaxLength=room?40:20;
        Engine.SelectedIndex=guest?1:0;
        Effort.SelectedIndex=0;
        EnginePicker.Visibility=Show(!guest);
        Form.Visibility=Show(!invite);
        Choices.Visibility=Show(invite);
        Details.Visibility=Show(!room);
        Source.Visibility=Show(guest);
        EngineRow.Visibility=Show(!promote);
        NameLabel.Text=room?"群聊名称":promote?"正式成员名称（请用新名字）":"成员名称";
        EditorTitle.Text=kind switch {
            "room"=>"新建群聊","invite"=>"邀请到「"+current!.Name+"」","guest"=>"临时邀请一轮",
            "promote"=>"将 "+source!.Name+" 转为正式成员",_=>"新建成员"};
        Explain.Text=kind switch {
            "room"=>"建群后可以从私聊群聊列表邀请成员。要让已有工程会话直接讨论，请从「消息」新建圆桌。",
            "invite"=>Share,
            "guest"=>"发送前再次确认。Claude Code 会从原会话创建分支，保留原上下文。回答会在本桌公开，答完自动暂停。请先核对原会话的共享权限。\n"+Share,
            "promote"=>"来源  "+source!.Source+"\n"+source.EngineName+"  ·  "+current!.Name+
                "\n只保存你在下方提炼的资料及来源。临时席位被替换，私聊和本桌都从新会话开始，不复制原文。",
            _=>"同一模型可以创建多名成员。人设随成员保留，每张桌和私聊各自使用独立会话。"};
        Save.Content=kind switch {
            "room"=>"创建群聊","invite"=>"确认邀请","guest"=>"授权分支并邀请","promote"=>"确认档案并转正",_=>"创建并私聊"};
        if (invite) {
            Guests.ItemsSource=data!.People.Where(p=>!data.Members.Any(m=>m.Id==p.Id))
                .Select(p=>Card(p.Id,p.Name,p.EngineName+"  "+p.Tags)).ToArray();
            if (Guests.Items.Count==0) Explain.Text="暂无可邀请的联系人。先新建成员，再回到这张桌邀请。";
        }
        Editor.Visibility=Visibility.Visible;
        if (!invite) Nickname.Focus();
    }

    private void CreateClicked(object sender,RoutedEventArgs e)
    {
        if (sender==Guest) OpenForm("guest");
        else if (sender==New) OpenForm("room");
        else OpenForm("person");
    }
    private void GuestClicked(object sender,RoutedEventArgs e)=>OpenForm("guest");
    private void InviteClicked(object sender,RoutedEventArgs e)=>OpenForm("invite");
    private void CloseClicked(object sender,RoutedEventArgs e)=>Editor.Visibility=Visibility.Collapsed;
    private void EngineChanged(object sender,SelectionChangedEventArgs e) {
        Native.Visibility=Show(Engine.SelectedIndex==1);
        if (data!=null && Engine.SelectedIndex==1 && !data.Cc) Warning.Text="未检测到 claude.exe，暂不能调用。";
        else Warning.Text="";
    }
    private void GuestSelected(object sender,SelectionChangedEventArgs e)
    {
        if (Guests.SelectedItem is Entry row && data!=null) {
            var p=data.People.Single(p=>p.Id==row.Id);
            Explain.Text=p.Name+"  /  "+p.EngineName+"\n"+Share;
        }
    }

    private async void SaveClicked(object sender,RoutedEventArgs e)
    {
        if (action=="invite" && Guests.SelectedItem==null) { Warning.Text="请先选择成员。"; return; }
        bool real=Engine.SelectedIndex==1;
        if (real && data?.Cc!=true) { Warning.Text="未在 PATH 找到 claude.exe，无法接入该引擎。"; return; }
        string? member=action=="invite"?(Guests.SelectedItem as Entry)?.Id:promoting?.Id;
        await ChangeAsync(new { op="chat."+action,room=operationRoom,member,name=Nickname.Text,
            persona=Persona.Text,tags=Tags.Text,engine=real?"cc":"demo",model=real?Model.Text:"",
            effort=real && Effort.SelectedIndex>0 ? Levels[Effort.SelectedIndex]:"",
            source=Session.Text,cwd=Workspace.Text,approved=true });
    }

    private void ExamplesClicked(object sender,RoutedEventArgs e)
    {
        bool canCreate=data?.Rooms.Length==0;
        SampleChat.Visibility=Show(canCreate);
        Examples.Visibility=Visibility.Visible;
        (canCreate?Example:Workbench).Focus();
    }
    private void CloseExamples(object sender,RoutedEventArgs e)
    {
        Examples.Visibility=Visibility.Collapsed;
        OpenExamples.Focus();
    }
    private void ExamplesKeyDown(object sender,KeyEventArgs e)
    {
        if(e.Key!=Key.Escape) return;
        e.Handled=true;
        CloseExamples(sender,e);
    }
    private async void ExampleClicked(object sender,RoutedEventArgs e)
    {
        CloseExamples(sender,e);
        if(data?.Rooms.Length!=0) return;
        await ChangeAsync(new {op="chat.example"});
        if (current!=null) { Draft.Text="@全体 从群聊切换到议题，哪些信息值得保留？"; Draft.Focus(); }
    }

    private void DraftChanged(object sender,TextChangedEventArgs e)
    {
        Hint.Visibility=Show(Draft.Text=="");
        Send.IsEnabled=!Busy && client!=null && !string.IsNullOrWhiteSpace(Draft.Text);
    }
    private void QuoteClicked(object sender,RoutedEventArgs e)
    {
        quote=visiblePosts.First(p=>p.Id==(long)((Button)sender).Tag);
        RenderQuote();
        Draft.Focus();
    }
    private async void EarlierClicked(object sender,RoutedEventArgs e)
    {
        if (visiblePosts.Count==0 || current==null) return;
        await RunAsync(async c=>{
            var result=await c.SendAsync(new{op="chat.history",room=current.Id,before=visiblePosts[0].Id});
            var page=result.Deserialize<Page>(Json) ?? throw new IOException("缺少消息记录");
            var previous=Scroll.ExtentHeight-Scroll.VerticalOffset;
            visiblePosts.InsertRange(0,page.Posts);
            Earlier.Visibility=Show(page.More);
            Feed.ItemsSource=visiblePosts.Select(Row).ToArray();
            Scroll.UpdateLayout();
            Scroll.ScrollToVerticalOffset(Math.Max(0,Scroll.ExtentHeight-previous));
        });
    }
    private void ClearQuote(object sender,RoutedEventArgs e) { quote=null; RenderQuote(); }
    private void RenderQuote()
    {
        QuoteBar.Visibility=Show(quote!=null);
        QuoteText.Text=quote==null?"":quote.Name+"  ·  "+Short(quote.Body);
    }
    private void KeyPressed(object sender,KeyEventArgs e)
    {
        if (e.Key==Key.Enter && Keyboard.Modifiers==ModifierKeys.Control && Send.IsEnabled) {
            e.Handled=true;
            SendClicked(sender,e);
        }
    }
    private async void StopClicked(object sender,RoutedEventArgs e) =>
        await ChangeAsync(new{op="chat.stop",room=current!.Id,topic=data!.Topic!.Id});
    private async void SendClicked(object sender,RoutedEventArgs e)
    {
        if (current==null || !Send.IsEnabled) return;
        var room=current.Id;
        var text=Draft.Text;
        var to=recipients[Recipient.SelectedIndex];
        var natural=Mode.SelectedIndex==0;
        var reference=quote?.Id;
        await RunAsync(async c=>{
            var preview=await c.SendAsync(new{op="chat.preview",room,text,to,natural,quote=reference});
            var native=preview.GetProperty("real").EnumerateArray().Select(x=>x.GetString()).ToArray();
            var warnings=preview.GetProperty("warnings").EnumerateArray().Select(x=>x.GetString()).ToArray();
            if (native.Length>0 || warnings.Length>0) {
                string targets=string.Join("、",preview.GetProperty("names").EnumerateArray().Select(x=>x.GetString()));
                var note=(warnings.Length==0?"":string.Join("\n",warnings)+"\n\n")+"先请 "+targets+" 接话。"+
                    (native.Length==0?"":"以下真实引擎可能收到内容并消耗额度\n\n"+string.Join("\n",native))
                    +"\n\n发送成员自身人设、桌名、在桌称呼、本次消息、可见引文和最多 8 条近期新增发言。原生会话会保留已接收的上下文。"
                    + (natural?"允许成员继续点名。":"仅回应本次点名。")
                    +"\n\n"+text[..Math.Min(text.Length,240)]+(text.Length>240?"…":"")+"\n\n确认发送？";
                if (!Confirm(note)) return;
            }
            await c.SendAsync(new{op="chat.send",requestId=Guid.NewGuid().ToString("N"),room,text,to,natural,quote=reference,
                approval=preview.GetProperty("token").GetString()});
            Draft.Clear();
            quote=null;
            RenderQuote();
            await LoadAsync(room);
            Scroll.ScrollToEnd();
        });
        Draft.Focus();
    }
}
