using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using Session = YuanTable.RoundView.Session;
using Contact = YuanTable.MemberWindow.Card;
using Catalog = YuanTable.MemberWindow.Catalog;
using Purpose = YuanTable.MemberWindow.Purpose;

namespace YuanTable;

public partial class ChatView
{
    private RoundView? bookOwner;
    private Catalog? directoryBook;
    private Dictionary<string,Session> bookSessions=new();
    private string[] bookWarnings=[];
    private Contact? SelectedContact=>BookRows.SelectedItem is Entry entry?
        directoryBook?.Cards.FirstOrDefault(c=>c.Id==entry.Id):null;

    private void ShowAddressBook(bool visible)
    {
        MessageList.Visibility=MessageBodyPanel.Visibility=Show(!visible);
        BookPage.Visibility=Show(visible);
        AddressBook.Foreground=(Brush)FindResource(visible?"Mint":"Muted");
        Messages.Foreground=(Brush)FindResource(!visible && !contacts?"Mint":"Muted");
        Contacts.Foreground=(Brush)FindResource(!visible && contacts?"Mint":"Muted");
    }

    internal Task OpenAddressBookAsync(RoundView owner)
    {
        bookOwner=owner;
        ShowAddressBook(true);
        CaptionChanged?.Invoke();
        return RunAsync(LoadBookAsync);
    }

    private async Task LoadBookAsync(CoreClient source)
    {
        string? selected=SelectedContact?.Id;
        BookAdd.IsEnabled=false;
        BookDetail.Visibility=BookFirst.Visibility=Visibility.Collapsed;
        BookEmpty.Visibility=Visibility.Visible;
        BookEmptyTitle.Text="正在读取通讯录…";
        BookEmptyHint.Text=BookNotice.Text=BookCount.Text="";
        directoryBook=null;
        BookRows.ItemsSource=null;
        try {
            // Create a neutral catalogue context. Never open a desk or populate its seats here.
            var data=await source.SendAsync(new {op="round.list"});
            var listing=await source.SendAsync(new {op="round.members.list"});
            if(source!=client) return;
            bookSessions=data.GetProperty("items").Deserialize<Session[]>(Json)!.ToDictionary(s=>s.Key);
            bookWarnings=data.GetProperty("errors").Deserialize<string[]>(Json)!;
            SetBook(listing.Deserialize<Catalog>(Json)!,selected);
        } catch {
            BookEmptyTitle.Text="通讯录加载失败";
            BookEmptyHint.Text="请查看上方原因，处理后点左下方的「刷新」。";
            throw;
        }
    }

    private void SetBook(Catalog book,string? selected)
    {
        directoryBook=book;
        BookNotice.Text=string.Join("\n",bookWarnings);
        BookAdd.IsEnabled=true;
        BookCommand.Text=book.Direct.Command;
        BookDirectHint.Text=book.Direct.Problem??(book.Cards.Length<2?
            "添加第二位联系人后，两人就可以跨桌互发短讯。":"正式联系人可跨桌互发短讯。临时成员和历任会话不参与。");
        FilterBook(selected);
    }

    private Session BoundSession(Contact c)=>bookSessions.GetValueOrDefault(c.Key)??c.Session;
    private void FilterBook(string? selected)
    {
        BookSearchHint.Visibility=Show(BookSearch.Text.Length==0);
        BookClear.Visibility=Show(BookSearch.Text.Length!=0);
        if(directoryBook==null) return;
        var query=BookSearch.Text.Trim();
        var rows=directoryBook.Cards.Where(c=>(c.Name+" "+c.Role+" "+BoundSession(c).Detail)
            .Contains(query,StringComparison.OrdinalIgnoreCase))
            .OrderBy(c=>c.Name,StringComparer.CurrentCultureIgnoreCase).Select(c=>{
                var session=BoundSession(c);
                var item=Card(c.Id,c.Name,session.Engine+"  ·  "+(c.Role.Length>0?c.Role:session.Title));
                return c.Avatar.Length>0?item with {Initial=c.Avatar}:item;
            }).ToArray();
        BookRows.ItemsSource=rows;
        BookRows.SelectedItem=rows.FirstOrDefault(r=>r.Id==selected)??rows.FirstOrDefault();
        if(BookRows.SelectedItem is { } current) BookRows.ScrollIntoView(current);
        bool empty=directoryBook.Cards.Length==0;
        BookCount.Text=query.Length==0?$"{rows.Length} 位联系人":$"找到 {rows.Length} 位联系人";
        BookEmpty.Visibility=Show(rows.Length==0);
        BookFirst.Visibility=Show(empty);
        BookEmptyTitle.Text=empty?"还没有联系人":"没找到匹配的联系人";
        BookEmptyHint.Text=empty?"选一条本机原会话，给它起个名字。之后无需同桌，也能互发短讯。":"试试其他名字、会话标题或工作区。";
    }

    private void BookSelected(object sender,SelectionChangedEventArgs e)
    {
        BookDetail.Visibility=Visibility.Collapsed;
        if(SelectedContact is not { } card || BookRows.SelectedItem is not Entry row) return;
        var session=BoundSession(card);
        var reason=bookSessions.ContainsKey(card.Key)?session.Problem:"未找到原会话，以下为上次绑定信息";
        BookState.Text=session.Engine+"  ·  "+(reason??"已绑定");
        BookState.Foreground=reason==null?(Brush)FindResource("Mint"):Brushes.SandyBrown;
        BookTile.Background=(Brush)new BrushConverter().ConvertFromString(row.Tile)!;
        BookInitial.Foreground=(Brush)new BrushConverter().ConvertFromString(row.Tint)!;
        BookInitial.Text=row.Initial;
        BookName.Text=card.Name;
        BookRole.Text=card.Role;
        BookRole.Visibility=Show(card.Role.Length>0);
        BookTitle.Text=session.Title;
        BookWorkspace.Text=string.IsNullOrWhiteSpace(session.Cwd)?"未提供工作区":session.Cwd;
        BookId.Text=session.Id;
        BookHistory.Visibility=Show(card.Prior.Length>0);
        BookHistory.IsExpanded=BookDirect.IsExpanded=false;
        BookPrevious.Text=string.Join("\n\n",card.Prior.Select(s=>s.Detail.TrimEnd()));
        BookDetail.Visibility=Visibility.Visible;
        BookDetail.ScrollToTop();
    }

    private void BookFiltered(object sender,TextChangedEventArgs e)=>FilterBook(SelectedContact?.Id);
    private void BookClearClicked(object sender,RoutedEventArgs e) { BookSearch.Clear(); BookSearch.Focus(); }
    private async void BookRefreshClicked(object sender,RoutedEventArgs e)=>await RunAsync(LoadBookAsync);
    private async void BookAddClicked(object sender,RoutedEventArgs e)=>await ManageContactAsync(Purpose.Add);
    private async void BookEditClicked(object sender,RoutedEventArgs e)=>await ManageContactAsync(Purpose.Edit);
    private async void BookRebindClicked(object sender,RoutedEventArgs e)=>await ManageContactAsync(Purpose.Rebind);

    private Task ManageContactAsync(Purpose purpose)=>RunAsync(async source=>{
        var contact=purpose==Purpose.Add?null:SelectedContact;
        if(bookOwner==null || directoryBook==null || purpose!=Purpose.Add && contact==null) return;
        var context=bookOwner;
        // A native conversation may have been created since the directory was opened.
        var data=await source.SendAsync(new {op="round.members.refresh"});
        if(source!=client) return;
        var book=data.GetProperty("book").Deserialize<Catalog>(Json)!;
        bookSessions=data.GetProperty("items").Deserialize<Session[]>(Json)!.ToDictionary(s=>s.Key);
        bookWarnings=data.GetProperty("errors").Deserialize<string[]>(Json)!;
        SetBook(book,SelectedContact?.Id);
        if(contact!=null && !book.Cards.Any(c=>c.Id==contact.Id && c.Key==contact.Key))
            throw new InvalidOperationException("联系人绑定已变化，请重新选人。");
        var picker=new MemberWindow(source,null,"",bookSessions.Values.ToArray(),[],new(),book,
            contact?.Key,context.HasMemberDraft,purpose) { Owner=Window.GetWindow(this) };
        picker.Notice.Text=BookNotice.Text;
        if(picker.ShowDialog()!=true || !picker.Changed || source!=client) return;
        context.MarkChangedRosters(picker.ChangedDesks);
        BookSearch.Clear();
        SetBook(picker.Book,picker.Book.Cards.Single(c=>c.Key==picker.SavedKey).Id);
        await LoadTablesAsync(source);
    });

    private async void BookDeleteClicked(object sender,RoutedEventArgs e)=>await RunAsync(async source=>{
        if(SelectedContact is not { } contact) return;
        var book=await MemberWindow.DeleteAsync(Window.GetWindow(this),source,null,contact,BoundSession(contact).Detail);
        if(book==null || source!=client) return;
        BookSearch.Clear();
        SetBook(book,null);
        await LoadTablesAsync(source);
    });
}
