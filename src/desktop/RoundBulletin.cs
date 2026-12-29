using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Data;
using System.Windows.Media;
using Entry=YuanTable.RoundBulletinPanel.Entry;
using Kind=YuanTable.RoundBulletinPanel.Kind;

namespace YuanTable;

public partial class RoundView
{
    // Bookmarks are private, per-table pointers for this app session. Only the
    // explicit quote action can move one into the material selected for a send.
    private readonly Dictionary<string,Dictionary<int,string>> bookmarksByDesk=[];
    private RoundBulletinPanel? bulletin;
    private string? bulletinPeer;

    private FrameworkElement BuildBulletin()
    {
        if(bulletin!=null) return bulletin;
        bulletin=new();
        bulletin.BoardLink.SetBinding(IsEnabledProperty,new Binding(nameof(IsEnabled)){Source=Board});
        bulletin.BoardLink.Click+=(_,_)=>{ if(Board.IsEnabled && CanUseBulletin) OpenWork("board"); };
        bulletin.QuoteAll.Click+=(_,_)=>QuoteFromBulletin(null);
        bulletin.Selected+=UseBulletinRow;
        bulletin.Clear();
        return bulletin;
    }

    private bool CanUseBulletin=>peer!=null && peer==bulletinPeer && client!=null && !busy &&
        edit==null && Body.IsEnabled;

    private void ClearBulletin()
    {
        bulletinPeer=null;
        bulletin?.Clear();
    }
    private static string LinePreview(string text)=>text.Trim().Split(['\r','\n'],2)[0];
    private static string BookmarkStamp(Post post)=>Fingerprint(new {post.Time,post.Author,post.Text});
    private static string SiteName(string? folder)=>string.IsNullOrWhiteSpace(folder)
        ?"":Path.GetFileName(folder.TrimEnd('\\','/'));

    private void RefreshBulletin(State state)
    {
        if(bulletin==null || peer==null || peer!=state.Peer) return;
        if(bulletinPeer!=peer) {
            ClearBulletin();
            bulletinPeer=peer;
        }
        var table=peer;
        var mint=(Brush)FindResource("Mint");
        var ink=(Brush)FindResource("Ink");
        var decisions=state.Posts.Where(p=>p.CanAnnounce==Visibility.Visible).Reverse().Take(4)
            .Select(p=>new Entry(table,Kind.Decision,p.Number,$"决定 #{p.Number}  ·  {p.TimeLabel}",LinePreview(p.Text),
                $"定位决定 #{p.Number}　{p.Text}",mint,mode!="execute" && !state.ReadOnly?"引用":null,
                $"引用决定 #{p.Number}")).ToArray();
        bulletin.DecisionsTitle.Text=decisions.Length==0?"暂无公开决定":"最近的公开决定";
        RoundBulletinPanel.Set(bulletin.Decisions,decisions);
        RefreshBookmarks();

        var tasks=mode=="execute"?taskRows.Where(t=>t.Attention || executions.Any(e=>e.InputNumber==t.Number))
            .Select(t=>new Entry(table,Kind.Task,t.Number,$"{t.Heading}  ·  {t.Status}",t.ShortGoal,
                $"展开任务 {t.Heading}　{t.Status}",t.Attention?Brushes.SandyBrown:mint)).ToArray():[];
        bulletin.TaskSection.Visibility=Shown(tasks.Length!=0);
        RoundBulletinPanel.Set(bulletin.Tasks,tasks);

        // A delivery stamp is not proof of user acceptance. Only identify the
        // repository if the editor's record names it for this exact input.
        var outcomes=(state.Outcomes??[]).Reverse().Where(c=>c.Archived || c.SameVersion(latestOutcome))
            .Take(3).Select(c=>{
                var roots=c.Parts.SelectMany(p=>editRows.Where(r=>r.InputNumber==p.Input).Select(r=>r.Root))
                    .OfType<string>().Where(s=>s.Length>0).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
                var suffix=roots.Length==0?"":roots.Length==1?" · "+SiteName(roots[0]):$" · {roots.Length} 仓";
                var caption=c.Archived?"已归档":c.State switch {"passed"=>"已验收","shelved"=>"已搁置",_=>"待验收"};
                return new Entry(table,Kind.Outcome,c.After,$"成果 v{c.Version} · {caption}{suffix}",LinePreview(c.Goal),
                    "定位本桌成果卡　"+c.Goal,ink,Key:c.Stamp);
            }).ToArray();
        bulletin.DeliverySection.Visibility=Shown(outcomes.Length>0);
        RoundBulletinPanel.Set(bulletin.Deliveries,outcomes);

        var latest=state.Posts.Where(p=>!p.Withdrawn && !p.Private)
            .GroupBy(p=>p.Author).ToDictionary(g=>g.Key,g=>g.Last().Number);
        var members=chosen.Select((seat,index)=>{
            var job=executions.FirstOrDefault(e=>e.Key==seat.Key);
            var talk=sideChats.FirstOrDefault(s=>s.Key==seat.Key);
            var queue=waiting.FirstOrDefault(w=>w.Key==seat.Key);
            int number=latest.GetValueOrDefault(seat.Key);
            var label=seat.Label??seat.Engine??$"席位 {index+1}";
            var location=SiteName(seat.Cwd);
            var note=seat.Problem??job?.Status??(talk!=null?talk.Active?"聊天中":"聊天待核对":
                queue!=null?$"排队第 {queue.Position} 位":seat.Harness=="agy" && !state.Online?"反重力未连接":
                number>0?$"最近发言 #{number}":"暂无公开发言");
            var tone=seat.Problem!=null || job is {Active:false} || talk is {Active:false} ||
                seat.Harness=="agy" && !state.Online?Brushes.SandyBrown:job!=null || talk!=null || queue!=null?mint:ink;
            return new Entry(table,Kind.Member,number,$"{index+1:00}　{label}"+(location.Length>0?"  ·  "+location:""),
                note,$"{label}　{seat.Engine}　{note}"+(number>0?$"　定位最近发言 #{number}":""),tone,
                seat.Problem==null && !state.ReadOnly?"@":null,$"在输入框提及 {label}",seat.Key);
        }).ToArray();
        bulletin.MemberTitle.Text=$"本桌成员  ·  {members.Length}";
        RoundBulletinPanel.Set(bulletin.Members,members);
    }

    private void UseBulletinRow(Entry row,bool action)
    {
        if(!CanUseBulletin || peer!=row.Table) return;
        switch(row.Section) {
            case Kind.Member when action:
                if(!readOnly && row.Key!=null && chosen.Any(s=>s.Key==row.Key && s.Problem==null)) InsertMention(row.Key);
                return;
            case Kind.Member when row.Number==0:
                Status.Text=row.Detail;return;
            case Kind.Task:
                if(mode!="execute" || taskRows.FirstOrDefault(t=>t.Number==row.Number) is not { } task) return;
                if(Equals(TaskList.SelectedItem,task)) ExpandBoard(true);
                else TaskList.SelectedItem=task;
                return;
            case Kind.Outcome:
                if(!Feed.Items.Cast<Post>().Any(p=>p.Number==row.Number && p.Outcomes.Any(o=>o.Stamp==row.Key))) {
                    Status.Text="成果卡已变化，请重新核对。";return;
                }
                break;
            case Kind.Bookmark when action:
                if(bookmarksByDesk.TryGetValue(row.Table,out var marks)) marks.Remove(row.Number);
                RefreshBookmarks();return;
            case Kind.Decision when action:
                QuoteFromBulletin(row.Number);return;
        }
        JumpPost(row.Number);
    }

    private Post[] BookmarkedPosts()
    {
        if(peer==null || peer!=bulletinPeer || !bookmarksByDesk.TryGetValue(peer,out var marks) || marks.Count==0) return [];
        var rows=boardPosts.Where(p=>p.CanQuote==Visibility.Visible && marks.TryGetValue(p.Number,out var stamp) &&
            BookmarkStamp(p)==stamp).ToArray();
        foreach(var id in marks.Keys.Where(n=>!rows.Any(p=>p.Number==n)).ToArray()) marks.Remove(id);
        return rows;
    }
    private void RefreshBookmarks()
    {
        if(bulletin==null || peer==null || peer!=bulletinPeer) return;
        var rows=BookmarkedPosts().Select(p=>new Entry(peer,Kind.Bookmark,p.Number,
            $"#{p.Number}  ·  {p.Speaker}",LinePreview(p.Text),$"定位原话 #{p.Number}　{p.Text}",
            (Brush)FindResource("Muted"),"×",$"移除书签 #{p.Number}")).ToArray();
        RoundBulletinPanel.Set(bulletin.Bookmarks,rows);
        bulletin.BookmarkTitle.Text=rows.Length==0?"原话书签":$"原话书签  ·  {rows.Length}";
        bulletin.NoBookmarks.Visibility=Shown(rows.Length==0);
        bulletin.QuoteAll.Visibility=Shown(rows.Length>0 && !readOnly && mode!="execute");
    }
    private void BookmarkClicked(object sender,RoutedEventArgs e)
    {
        if(!CanUseBulletin || sender is not Button {DataContext:Post post} || post.CanQuote!=Visibility.Visible ||
           !Feed.Items.Contains(post)) return;
        if(!bookmarksByDesk.TryGetValue(peer!,out var marks)) bookmarksByDesk[peer!]=marks=[];
        if(marks.Remove(post.Number)) Status.Text=$"已移除书签 #{post.Number}。";
        else {
            if(marks.Count>=8) { Status.Text="最多保留 8 条书签，请先移除一条。";return; }
            marks.Add(post.Number,BookmarkStamp(post));
            Status.Text=$"原话 #{post.Number} 已加入本桌书签，本次打开期间保留。";
        }
        RefreshBookmarks();
    }
    private void QuoteFromBulletin(int? decision)
    {
        if(!CanUseBulletin || readOnly || mode=="execute") return;
        var requested=decision is int id?boardPosts.Where(p=>p.Number==id && p.CanAnnounce==Visibility.Visible)
            .ToArray():BookmarkedPosts();
        if(requested.Length==0 || requested.Any(p=>!Feed.Items.Cast<Post>().Any(x=>
            x.Number==p.Number && x.CanQuote==Visibility.Visible && x.Text==p.Text))) {
            Status.Text="原话已变化，未添加引用。";return;
        }
        var add=requested.Select(p=>p.Number).Except(quotes).ToArray();
        if(quotes.Count+add.Length>8) { Status.Text="最多引用 8 条原话，当前选择未变。";return; }
        CancelHold();
        quotes.AddRange(add);
        UpdateQuote();
        Buttons();
        Draft.Focus();
    }
}
