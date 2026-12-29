using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using Session = YuanTable.RoundView.Session;

namespace YuanTable;

public partial class RoundView
{
    private readonly Dictionary<string,string> localLabels=new();
    private record MemberSnapshot(Session[] Items,string[] Errors,MemberWindow.Catalog Book);
    internal void OpenMembers()=>ShowMembers(null);
    private void MembersClicked(object sender,RoutedEventArgs e)=>OpenMembers();
    private void SeatMemberClicked(object sender,RoutedEventArgs e)=>ShowMembers((string)((Button)sender).Tag);
    private void PostMemberClicked(object sender,RoutedEventArgs e)
    {
        var number=(int)((Button)sender).Tag;
        if(Feed.Items.OfType<Post>().FirstOrDefault(p=>p.Number==number) is { } post) ShowMembers(post.Author);
    }

    private async void ShowMembers(string? key)
    {
        if(!MembersButton.IsEnabled) { Status.Text="请先处理当前操作或待核对回执。";return; }
        await Run(async()=>{
            // A local session may have been opened after the table was loaded.
            // Refresh availability only, without selecting a different table or resetting drafts.
            var data=await client!.SendAsync(new {op="round.members.refresh",peer});
            if(data.Deserialize<MemberSnapshot>(options) is not {Items:not null,Errors:not null,Book:not null} latest)
                throw new InvalidOperationException("未能核实最新的本机会话，请重新打开通讯录。");
            items=latest.Items;
            IndexErrors.Text=string.Join("\n",latest.Errors);
            var picker=new MemberWindow(client,peer,deskTitle,items,chosen,localLabels,latest.Book,key,HasMemberDraft) {
                Owner=Window.GetWindow(this)
            };
            if(latest.Errors.Length>0) picker.Notice.Text=IndexErrors.Text;
            picker.ShowDialog();
            if(!picker.Changed && peer!=null) return;
            foreach(var desk in picker.ChangedDesks) changedRosters.Add(desk);
            var labels=picker.Book.Cards.ToDictionary(c=>c.Key,c=>c.Name);
            items=items.Select(s=>s with {Label=labels.GetValueOrDefault(s.Key)}).ToArray();
            if(peer==null) {
                var available=items.ToDictionary(s=>s.Key);
                chosen.Clear();
                foreach(var picked in picker.Members)
                    chosen.Add(available.GetValueOrDefault(picked.Key)??(picked with {Problem="原会话已不可用，请移除或刷新。"}));
                Filter();
                ShowSelection();
                return;
            }
            token=skip=autoPreviewToken=extensionPreviewToken=null;
            QuickResetReview();
            Display(await Request(new {op="round.status"}));
            if(picker.RosterChanged) ConfigureAgenda(false);
            Status.Text="已更新成员。未发消息，下次发送请重新核对名单和可见历史。";
        });
    }
    internal void MarkChangedRosters(IEnumerable<string> tables)=>changedRosters.UnionWith(tables);
    internal bool HasMemberDraft(string table)
    {
        if(table==peer) RememberQuick();
        return HasComposerDraftFor(table) || HasStoredWorkDraft(table) || WorkPanel.HasMemberDraftFor(table) ||
            (table==peer?quotes.Count>0:drafts.GetValueOrDefault(table).Quotes is {Length:>0}) ||
            quickDrafts.Any(x=>x.Key.Desk==table && (!string.IsNullOrWhiteSpace(x.Value.Text)
                || x.Value.Sources.Length>0 || x.Value.Repo.Length>0));
    }
}

public partial class MemberWindow : Window
{
    internal enum Purpose { Seats, Add, Rebind, Edit }
    private readonly Purpose purpose;
    internal string? SavedKey {get;private set;}
    internal record Card(string Id,string Key,string Name,string Role,string Avatar,Session Session,Session[] Prior);
    internal record BindingInfo(string? Id,string? Alias);
    internal record DirectInfo(string Command,string? Problem);
    internal record Catalog(Card[] Cards,Dictionary<string,BindingInfo> Seats,Dictionary<string,Session> Former,DirectInfo Direct);
    private record DeskChange(string Peer,string Title,string? Before,string Label,int[] Selected);
    private record Review(string Token,DeskChange[] Effects);
    private record Hit(string Key,string Result);
    private record Row(Session Item,Card? Card,bool Seated,string? Label,bool Available,bool Former)
    {
        public string Caption=>(Card is {Avatar.Length:>0}?Card.Avatar+"  ":"")+
            (Label??Card?.Name??Item.Title)+(Seated?"  ·  已选":"");
        public string Sub=>(Available?"":"缺席  ·  ")+Item.Engine+"  ·  "+Item.Id[Math.Max(0,Item.Id.Length-6)..]+
            (Card!=null || Label!=null?"  ·  "+Item.Title:"");
        public string Detail=>Item.Detail;
        public Brush Color=>Available?Brushes.LightSlateGray:Brushes.SandyBrown;
    }
    private readonly JsonSerializerOptions options=new(){PropertyNameCaseInsensitive=true};
    private readonly CoreClient client;
    private readonly string? peer;
    private readonly Session[] items;
    private readonly Dictionary<string,string> aliases;
    private readonly Func<string,bool> isDraft;
    private Row[] catalog=[];
    private Row? original;
    private HashSet<string>? hits;
    private static readonly string[] histories=["none","decisions","minutes","selected","all"];
    internal Catalog Book {get;private set;}
    internal List<Session> Members {get;}
    internal bool Changed {get;private set;}
    internal HashSet<string> ChangedDesks {get;}=new();
    internal bool RosterChanged {get;private set;}

    internal MemberWindow(CoreClient core,string? desk,string title,Session[] available,List<Session> seats,
        Dictionary<string,string> aliases,Catalog book,string? key,Func<string,bool> draft,Purpose purpose=Purpose.Seats)
    {
        this.purpose=purpose;
        client=core;
        peer=desk;
        items=available;
        Members=[..seats];
        this.aliases=aliases;
        Book=book;
        isDraft=draft;
        InitializeComponent();
        Width=Math.Min(Width,SystemParameters.WorkArea.Width);
        Height=Math.Min(Height,SystemParameters.WorkArea.Height);
        Closing+=(_,e)=>e.Cancel=!IsEnabled;
        Heading.Text=peer==null?"邀请成员":"管理成员  /  "+title;
        if(purpose!=Purpose.Seats) {
            if(desk!=null || seats.Count!=0) throw new InvalidOperationException("管理联系人时不能指定圆桌席位。");
            var card=book.Cards.FirstOrDefault(c=>c.Key==key);
            if(purpose!=Purpose.Add && card==null) throw new InvalidOperationException("原绑定已变化，请刷新通讯录。");
            Title=Heading.Text=purpose switch {
                Purpose.Add=>"添加联系人 · 选择原会话", Purpose.Rebind=>"为「"+card!.Name+"」换绑原会话", _=>"编辑联系人"
            };
            Done.Content="取消";
            Scope.Visibility=DirectPanel.Visibility=Visibility.Collapsed;
            if(purpose==Purpose.Edit) {
                MinWidth=420;
                Width=Math.Min(Width,520);
                CandidateList.Visibility=Visibility.Collapsed;
                CandidateWidth.Width=CandidateGap.Width=new GridLength(0);
            }
        }
        HistoryScope.ItemsSource=new[]{"从现在开始","决定","纪要（决定与收尾）","指定原话编号，空格分隔，最多 8 条","全部公开发言"};
        HistoryScope.SelectionChanged+=(_,_)=>Numbers.Visibility=Show(HistoryScope.SelectedIndex==3);
        HistoryScope.SelectedIndex=0;
        Scope.ItemsSource=new[]{"通讯录",peer==null?"已选成员":"本桌成员","本机原会话","全部（含缺席与历任）"};
        Scope.SelectionChanged+=(_,_)=>ResetFilter();
        Query.TextChanged+=(_,_)=>ResetFilter();
        Rebuild(key);
    }
    private static Visibility Show(bool yes)=>yes?Visibility.Visible:Visibility.Collapsed;
    private bool Linked(Row row)=>row.Card!=null && Book.Seats.GetValueOrDefault(row.Item.Key)?.Id==row.Card.Id;
    private void Rebuild(string? focus=null)
    {
        ConsultCommand.Text=Book.Direct.Command;
        DirectHint.Text=Book.Direct.Problem??(Book.Cards.Length<2?
            "添加至少两张正式身份牌即可互发短讯，无需同桌。":
            "正式联系人可以跨桌互发短讯。临时成员和历任会话不在收件名单内。");
        var cards=Book.Cards.ToDictionary(c=>c.Key);
        var actual=items.ToDictionary(s=>s.Key);
        var seats=Members.ToDictionary(s=>s.Key);
        catalog=items.Concat(Members).Concat(Book.Cards.Select(c=>c.Session)).Concat(Book.Former.Values)
            .DistinctBy(s=>s.Key).Select(s=>{
                var member=seats.GetValueOrDefault(s.Key);
                var label=peer==null?aliases.GetValueOrDefault(s.Key):member?.Label;
                var card=cards.GetValueOrDefault(s.Key);
                // The session snapshot can outlive a rename, rebind or deletion in this dialog.
                return new Row(s with {Label=card?.Name},card,member!=null,label,
                    actual.TryGetValue(s.Key,out var item) && item.Problem==null,
                    member==null && Book.Former.ContainsKey(s.Key));
            }).ToArray();
        original=purpose==Purpose.Rebind?catalog.Single(r=>r.Item.Key==focus && r.Card!=null):null;
        Query.Clear();
        bool picking=purpose is Purpose.Add or Purpose.Rebind;
        Scope.SelectedIndex=picking?2:focus!=null?3:Book.Cards.Length>0?0:2;
        ResetFilter();
        if(focus==null || picking) return;
        Rows.SelectedItem=catalog.FirstOrDefault(r=>r.Item.Key==focus);
        if(Rows.SelectedItem!=null) Rows.ScrollIntoView(Rows.SelectedItem);
        else Notice.Text="无法核实历史作者。没有自动选择替代会话。";
    }
    private void ResetFilter()
    {
        hits=null;
        HitSummary.Text="";
        Filter();
    }
    private void Filter()
    {
        var query=Query.Text.Trim();
        var rows=catalog.Where(r=>(purpose==Purpose.Seats || purpose==Purpose.Edit || r.Card==null) &&
            (Scope.SelectedIndex switch {
            0=>r.Card!=null,1=>r.Seated,2=>r.Available,_=>true}) &&
            (hits==null || hits.Contains(r.Item.Key)) &&
            (r.Caption+" "+r.Card?.Name+" "+r.Card?.Role+" "+r.Detail).Contains(query,StringComparison.OrdinalIgnoreCase)).ToArray();
        Rows.ItemsSource=rows;
        Rows.SelectedIndex=-1;
        ListNote.Text=purpose is Purpose.Add or Purpose.Rebind?
            (rows.Length==0?"没有匹配的未绑定原会话。请核对筛选或刷新通讯录。":$"{rows.Length} 条未绑定的本机原会话"):
            Scope.SelectedIndex==0 && Book.Cards.Length==0?"通讯录暂无身份牌。切换到「本机原会话」可添加。":
            rows.Length==0?"没有匹配的会话。请切换范围或修改筛选。":$"{rows.Length} 条候选  ·  核对编号后选择";
        int count=rows.Count(r=>r.Available);
        FindPhrase.IsEnabled=count is >0 and <=12 && hits==null;
        FindPhrase.Content=count>12?"请筛至 12 条以内":$"在 {count} 条可用会话中定位";
        ClearHits.IsEnabled=hits!=null;
        SelectedRow();
    }
    private async Task Run(Func<Task> task)
    {
        if(!IsEnabled) return;
        IsEnabled=false;
        Notice.Text="";
        try { await task(); }
        catch(Exception e) { Notice.Text=e.Message; }
        finally { IsEnabled=true; }
        if(purpose!=Purpose.Seats && Changed) DialogResult=true;
    }
    private async void FindClicked(object sender,RoutedEventArgs e)=>await Run(async()=>{
        var keys=Rows.Items.Cast<Row>().Where(r=>r.Available).Select(r=>r.Item.Key).ToArray();
        var found=(await client.SendAsync(new {op="round.members.find",peer,keys,text=Phrase.Text.Trim()})).Deserialize<Hit[]>(options)!;
        Phrase.Clear();
        hits=found.Where(x=>x.Result=="matched").Select(x=>x.Key).ToHashSet();
        int partial=found.Count(x=>x.Result is "partial" or "unavailable");
        HitSummary.Text=$"命中 {hits.Count} 条。"+(partial>0?$"{partial} 条未能完整核对。":"")+
            (hits.Count==0?"未命中不代表不存在。":"请自行核对原会话。");
        Filter();
    });
    private void ClearHitsClicked(object sender,RoutedEventArgs e) { Phrase.Clear();ResetFilter(); }
    private void Selected(object sender,SelectionChangedEventArgs e)=>SelectedRow();
    private void SelectedRow()
    {
        Changing.Visibility=Show(original!=null && purpose==Purpose.Seats);
        ChangingTitle.Text="正在为 "+original?.Caption+" 选择接任会话";
        var row=Rows.SelectedItem as Row;
        Details.Visibility=Show(row!=null);
        Empty.Text=row!=null?"":purpose==Purpose.Add?"先从左侧选一条原会话，再填写联系人名字。":
            original==null?"选择左侧联系人查看身份牌，或切到「本机原会话」添加临时成员。":"从左侧选择另一条原会话。";
        if(row==null) return;
        var card=row.Card;
        bool active=row.Seated && peer!=null,known=card!=null,changing=original!=null;
        IdentityTitle.Text=row.Caption;
        IdentityDetails.Text=row.Detail;
        RoleInfo.Text=(row.Former?"原席已离桌，原发言仍归这条会话。\n":"")+
            (known?"正式联系人  ·  "+card!.Name+"  "+card.Role:"临时成员  ·  本桌称呼不影响其他桌");
        Previous.Visibility=Show(card?.Prior.Length>0);
        FormerInfo.Text=card==null?"":string.Join("\n\n",card.Prior.Select(s=>s.Detail));
        Profile.Visibility=Show(!changing && (known || row.Available));
        Profile.Header=known?"编辑全局身份牌":active?"转为正式联系人":"新增正式联系人";
        DeleteCard.Visibility=Show(!changing && known);
        Previous.IsExpanded=Profile.IsExpanded=false;
        Nick.Text=card?.Name??row.Label??"";
        Avatar.Text=card?.Avatar??"";
        Role.Text=card?.Role??"";
        AliasPanel.Visibility=Show(!changing && (active || row.Available));
        AliasHint.Text=known && (!active || Linked(row))?"本桌备注（留空使用通讯录名称）":"本桌昵称";
        Alias.Text=peer==null?aliases.GetValueOrDefault(row.Item.Key)??"":
            Book.Seats.GetValueOrDefault(row.Item.Key)?.Alias??"";
        HistoryPanel.Visibility=Show(peer!=null && (!changing?!active:original!.Seated));
        HistoryScope.SelectedIndex=0;
        Numbers.Clear();
        Invite.IsEnabled=changing?row.Available && row.Item.Key!=original!.Item.Key:row.Available || active;
        Invite.Content=changing?"核对换绑":active?"保存本桌备注":peer==null?
            row.Seated?"更新已选成员":"加入建桌名单":known?"邀请到本桌":"临时邀请";
        Attach.Visibility=Show(!changing && active && known && !Linked(row));
        Change.Visibility=Show(!changing && (active || known));
        Leave.Visibility=Show(!changing && active);
        if(purpose!=Purpose.Seats) {
            AliasPanel.Visibility=RoleInfo.Visibility=Change.Visibility=DeleteCard.Visibility=Previous.Visibility=Visibility.Collapsed;
            SeatActions.Visibility=Show(changing);
            Profile.Header="联系人资料";
            Profile.IsExpanded=!changing;
            Save.Content=known?"保存修改":"核对并添加";
            Save.Style=(Style)FindResource("Primary");
        }
    }
    private void ChangeClicked(object sender,RoutedEventArgs e)
    {
        original=(Row)Rows.SelectedItem;
        Scope.SelectedIndex=2;
        Query.Clear();
        ResetFilter();
    }
    private void CancelChangeClicked(object sender,RoutedEventArgs e)=>Rebuild(original?.Item.Key);
    private void SaveClicked(object sender,RoutedEventArgs e)=>Modify(((Row)Rows.SelectedItem).Card==null?"register":"profile");
    private void DeleteCardClicked(object sender,RoutedEventArgs e)=>Modify("delete");
    private void LeaveClicked(object sender,RoutedEventArgs e)=>Modify("remove");
    private void AttachClicked(object sender,RoutedEventArgs e)=>Modify("attach");
    private void InviteClicked(object sender,RoutedEventArgs e)
    {
        var row=(Row)Rows.SelectedItem;
        if(original!=null) { Modify("replace");return; }
        if(peer!=null) { Modify(row.Seated?"alias":"join");return; }
        if(!row.Seated) Members.Add(row.Item);
        string alias=Alias.Text.Trim();
        if(alias.Length>0) aliases[row.Item.Key]=alias;
        else aliases.Remove(row.Item.Key);
        Changed=true;
        Rebuild();
        Notice.Text=$"已选 {Members.Count} 席。完成后返回建桌，可继续调整顺序。";
    }
    private async void Modify(string action)=>await Run(async()=>{
        var row=(Row)Rows.SelectedItem;
        var from=original??row;
        if(action=="delete") {
            var result=await DeleteAsync(this,client,peer,from.Card!,from.Detail);
            if(result==null) return;
            Book=result;
            Changed=true;
            Rebuild();
            Scope.SelectedIndex=0;
            Notice.Text="身份牌已删除。原会话、席位和历史记录已保留。";
            return;
        }
        bool global=action=="replace" && from.Card!=null && (!from.Seated || peer==null || Linked(from));
        var key=from.Item.Key;
        var numbers=Numbers.Text.Split([' ', ',', '，', '、', '#'],StringSplitOptions.RemoveEmptyEntries)
            .Select(s=>int.TryParse(s,out int n)?n:0).ToArray();
        var command=new {op="round.members.preview",peer,action,key,name=Nick.Text.Trim(),alias=Alias.Text.Trim(),
            role=Role.Text.Trim(),avatar=Avatar.Text.Trim(),history=histories[HistoryScope.SelectedIndex],numbers,
            target=row.Item.Key,global,cardId=from.Card?.Id};
        var review=(await client.SendAsync(command)).Deserialize<Review>(options)!;
        var changes=review.Effects;
        if(action is "join" or "remove" or "replace" && changes.FirstOrDefault(d=>isDraft(d.Peer)) is { } blocked) {
            Notice.Text="「"+blocked.Title+"」有未发草稿或引用。为避免更换收件人，请先返回处理。";
            return;
        }
        string header=action switch {
            "register"=>"新增正式联系人","profile"=>"修改所有关联桌的身份牌","alias"=>"更新本桌备注",
            "remove"=>"从本桌移出，保留历史","attach"=>"关联已有身份牌","join"=>"邀请成员到本桌",
            _=>global?"为正式联系人换绑，影响所有关联桌":"仅为本桌临时成员换绑"
        };
        string info=from.Caption+"\n"+from.Detail;
        if(original!=null) info+="\n\n接任会话\n"+row.Detail;
        if(action is "register" or "profile") info+="\n\n身份牌　"+command.avatar+" "+command.name+"　"+command.role;
        if(action=="register" || global && action=="replace")
            info+="\n\n绑定的原会话可以与其他正式联系人互发短讯，无需同桌。每轮可主动问一人一次，会消耗对方额度。";
        if(global && action=="replace")
            info+="\n原绑定的短讯联系人码将失效。已发出的消息无法撤回。";
        foreach(var d in changes) {
            var range=d.Selected.Length>0?$"可补收 {d.Selected.Length} 条公开发言　#"+string.Join("、#",d.Selected.Take(8))+
                (d.Selected.Length>8?"…":""):"不补收旧发言";
            info+="\n\n"+d.Title+"  ·  "+d.Peer[^8..]+"  →  "+d.Label+
                (action is "join" or "replace"?"\n"+range:"");
        }
        if(global) info+="\n\n原席的历史和回执保留。接任者需重新核对授权，不继承原席的已读记录。";
        if(!ConfirmChanges(this,header,info,"确认")) return;
        Book=(await client.SendAsync(new {op="round.members.apply",peer,token=review.Token,confirmed=true})).Deserialize<Catalog>(options)!;
        if(action is "join" or "remove" or "replace")
            foreach(var change in changes) ChangedDesks.Add(change.Peer);
        Changed=true;
        if(purpose!=Purpose.Seats) { SavedKey=row.Item.Key; return; }
        if(peer!=null && changes.Any(d=>d.Peer==peer)) {
            var updated=(await client.SendAsync(new {op="round.status"})).GetProperty("selected").Deserialize<Session[]>(options)!;
            RosterChanged|=!Members.Select(s=>s.Key).SequenceEqual(updated.Select(s=>s.Key));
            Members.Clear();
            Members.AddRange(updated);
        }
        if(peer==null && global && from.Seated) {
            Members.RemoveAll(s=>s.Key==key);
            aliases.Remove(key);
        }
        Rebuild();
        Notice.Text=header+"已完成。"+(peer==null && global && from.Seated?"请重新选入接任会话。":"未发消息。");
    });
    internal static async Task<Catalog?> DeleteAsync(Window owner,CoreClient client,string? peer,Card card,string detail)
    {
        var json=new JsonSerializerOptions(JsonSerializerDefaults.Web);
        var review=(await client.SendAsync(new {op="round.members.preview",peer,action="delete",key=card.Key,cardId=card.Id}))
            .Deserialize<Review>(json)!;
        var info=$"删除「{card.Name}」的身份牌和牌内历任名单？\n"+
            "原会话、历史发言和回执都会保留，历任成员的原话仍可在原桌查看。\n\n"+
            detail.TrimEnd()+"\n\n"+(review.Effects.Length==0?"没有关联圆桌。":
                $"以下 {review.Effects.Length} 张桌的席位将转为临时成员，保留各桌当前称呼。")+
            "\n原绑定的短讯联系人码将失效。已发出的消息无法撤回。";
        foreach(var d in review.Effects) info+="\n\n"+d.Title+"  ·  "+d.Peer[^8..]+"  →  "+d.Label;
        if(!ConfirmChanges(owner,"删除通讯录身份牌",info,"确认删除")) return null;
        return (await client.SendAsync(new {op="round.members.apply",peer,token=review.Token,confirmed=true})).Deserialize<Catalog>(json)!;
    }
    private static bool ConfirmChanges(Window owner,string heading,string info,string confirmLabel)
    {
        var yes=new Button {Content=confirmLabel,Style=(Style)owner.FindResource("Primary"),Margin=new Thickness(10,0,0,0)};
        var buttons=new StackPanel {Orientation=Orientation.Horizontal,HorizontalAlignment=HorizontalAlignment.Right,
            Margin=new Thickness(0,14,0,0),Children={new Button {Content="取消",IsCancel=true},yes}};
        DockPanel.SetDock(buttons,Dock.Bottom);
        var dialog=new Window {Owner=owner,WindowStartupLocation=WindowStartupLocation.CenterOwner,Title=heading,
            Width=Math.Min(550,owner.ActualWidth),Height=Math.Min(470,owner.ActualHeight),Background=owner.Background,Foreground=owner.Foreground,
            FontFamily=owner.FontFamily,FontSize=owner.FontSize,ShowInTaskbar=false,
            Content=new DockPanel {Margin=new Thickness(20),Children={buttons,new ScrollViewer {
                VerticalScrollBarVisibility=ScrollBarVisibility.Auto,Content=new TextBlock {
                    Text=info+"\n\n本次只更新成员，不调用模型。",TextWrapping=TextWrapping.Wrap
                }
            }}}};
        yes.Click+=(_,_)=>dialog.DialogResult=true;
        return dialog.ShowDialog()==true;
    }
}
