using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace YuanTable;

public partial class RoundBulletinPanel : UserControl
{
    internal enum Kind { Decision, Bookmark, Task, Outcome, Member }
    internal sealed record Entry(string Table, Kind Section, int Number, string Heading, string Detail,
        string Hint, Brush Tone, string? Action=null, string? ActionHint=null, string? Key=null)
    {
        public Visibility ActionVisibility=>Action==null?Visibility.Collapsed:Visibility.Visible;
    }
    internal event Action<Entry,bool>? Selected;

    public RoundBulletinPanel()=>InitializeComponent();

    private void ItemClicked(object sender,RoutedEventArgs e)=>SelectRow(sender,false);
    private void ActionClicked(object sender,RoutedEventArgs e)=>SelectRow(sender,true);
    private void SelectRow(object sender,bool action)
    {
        if(sender is Button {DataContext:Entry item} && (!action || item.Action!=null)) Selected?.Invoke(item,action);
    }

    // Keep the current focus and scroll anchor when unrelated seats change.
    internal static void Set(ItemsControl list, Entry[] rows)
    {
        if(list.ItemsSource is not Entry[] old || !old.SequenceEqual(rows)) list.ItemsSource=rows;
    }
    internal void Clear()
    {
        foreach(var list in new[]{Decisions,Bookmarks,Tasks,Deliveries,Members}) list.ItemsSource=null;
        QuoteAll.Visibility=TaskSection.Visibility=DeliverySection.Visibility=Visibility.Collapsed;
        DecisionsTitle.Text="公开决定";
        BookmarkTitle.Text="原话书签";
        NoBookmarks.Visibility=Visibility.Visible;
        MemberTitle.Text="本桌成员";
        NoticeScroll.ScrollToTop();
        MemberScroll.ScrollToTop();
    }
}
