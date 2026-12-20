using System.Windows;
using System.Windows.Controls;

namespace YuanTable;

internal record DeskIssue(string Kind,string Label,int? Number=null,string? Request=null,string? MessageId=null)
{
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
    internal void UpdateTables(RecentTable[] tables)
    {
        var next=tables.SelectMany(t=>t.Issues.Select(i=>new Target(t.Peer,t.Title,i))).ToArray();
        if(current!=null && current.SequenceEqual(next)) return;
        current=next;
        var items=next.GroupBy(t=>t.Issue.Group).OrderBy(g=>g.Key=="等我处理"?0:g.Key=="需要核对"?1:2).ToArray();
        Items.ItemsSource=items;
        ClearNote.Visibility=items.Length==0?Visibility.Visible:Visibility.Collapsed;
    }
    private void ItemClicked(object sender,RoutedEventArgs e)
    {
        if(sender is Button {Tag:Target row}) {
            Selection=row;
            DialogResult=true;
        }
    }
}
