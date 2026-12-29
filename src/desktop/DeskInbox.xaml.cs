using System.Windows;
using System.Windows.Controls;

namespace YuanTable;

internal record DeskIssue(string Kind,string Label,int? Number=null,string? Request=null,string? MessageId=null,string? Ticket=null)
{
    // Only these transitions need attention outside the app. No task text,
    // approval payload or member name is used to build a notification.
    internal string? Alert=>Kind switch {
        "approval"=>"等待你审批",
        "decision"=>"等待你拍板",
        "card"=>Label=="待拍板"?"等待你拍板":"有问题等你回答",
        "receipt" or "execution" or "edits" or "batch"=>"有记录待核对",
        "interrupted"=>"排队已停止",
        "cooperation"=>Number==null?"协作需要核对":"协作任务待验收",
        "outcome"=>"成果待最终验收",
        "limit"=>"协作预算、额度或时限已到",
        "discussionLimit"=>"本次讨论已达上限",
        "request" when Label=="待验收"=>"交付待验收",
        "request" when Label is "待澄清" or "遇到阻塞" or "对方未接受"=>"有依赖需要处理",
        _=>null
    };
    public string Group=>Kind switch {
        "running" or "waiting"=>"进行中", "execution" or "receipt" or "batch" or "edits" or "interrupted"=>"需要核对", _=>"等我处理"
    };
}

public partial class DeskInbox : Window
{
    internal record Target(string Peer,string Title,DeskIssue Issue)
    {
        public string Detail=>Issue.Label+(Issue.Number!=null?"  #"+Issue.Number:Issue.Request!=null?"  "+Issue.Request:"");
    }
    internal Target? Selection {get; private set;}
    private Target[]? current;
    internal DeskInbox(RecentTable[] tables)
    {
        InitializeComponent();
        UpdateTables(tables);
    }
    internal DeskInbox(Target[] outstanding)
    {
        InitializeComponent();
        Title="退出圆桌 · YuanTable";
        Heading.Text="退出前核对";
        Hint.Text="退出会中断运行，取消排队和未使用的授权。已投递的调用可能仍计费，重开后请核对回执。未发送的草稿不会自动发送。";
        Quit.Visibility=Visibility.Visible;
        Display(outstanding);
    }
    private void QuitClicked(object sender,RoutedEventArgs e)=>DialogResult=true;
    internal void UpdateTables(RecentTable[] tables)
    {
        Display(Targets(tables));
    }
    private void Display(Target[] next)
    {
        if(current!=null && current.SequenceEqual(next)) return;
        current=next;
        var items=next.GroupBy(t=>t.Issue.Group).OrderBy(g=>g.Key=="等我处理"?0:g.Key=="需要核对"?1:2).ToArray();
        Items.ItemsSource=items;
        ClearNote.Visibility=items.Length==0?Visibility.Visible:Visibility.Collapsed;
    }
    internal static Target[] Targets(IEnumerable<RecentTable> tables)=>tables
        .SelectMany(t=>t.Issues.Select(i=>new Target(t.Peer,t.Title,i)))
        .DistinctBy(t=>(t.Peer,t.Issue)).ToArray();
    private void ItemClicked(object sender,RoutedEventArgs e)
    {
        if(Quit.Visibility==Visibility.Visible) return;
        if(sender is Button {Tag:Target row}) {
            Selection=row;
            DialogResult=true;
        }
    }
}
