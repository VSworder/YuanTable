using System.Windows;
using System.Windows.Controls;

namespace YuanTable;

internal partial class RoundHelpWindow : Window
{
    internal record Inbox(Entry[] Items,int Invalid);
    internal record Entry(string HelpId,long Created,long Expires,string To,string Text,string Status,bool Meeting=false)
    {
        public string Label=>(Meeting?"短会  ":"")+ShortId+"　"+(Status switch {
            "pending"=>"待确认","rejected"=>"已拒绝","answered"=>"已收录","expired"=>"已过期",
            "reserved"=>"待核对","uncertain"=>"回执待核对","dismissed"=>"已结束",_=>"状态未知"
        });
        public string ShortId=>HelpId[..10];
        public string Summary=>Text.Replace('\n',' ').Replace('\r',' ');
        public string Time=>DateTimeOffset.FromUnixTimeMilliseconds(Created).LocalDateTime.ToString("MM-dd HH:mm");
        public string Expiry=>DateTimeOffset.FromUnixTimeMilliseconds(Expires).LocalDateTime.ToString("MM-dd HH:mm");
    }
    private record TargetSeat(string Key,string Label,string Detail)
    {
        public override string ToString()=>Label;
    }
    private readonly bool continuing;
    private Entry? Selected=>Proposals.SelectedItem as Entry;
    private bool Pending=>Selected is {Status:"pending"} entry &&
        entry.Expires>DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    internal string ProposalId=>Selected!.HelpId;
    internal bool IsMeeting=>Selected?.Meeting==true;
    internal string ProposalText=>Selected!.Text;
    internal string RecipientKey=>((TargetSeat)Recipient.SelectedItem).Key;
    internal bool Reject { get; private set; }
    internal bool OpenRequests { get; private set; }
    internal RoundHelpWindow(Inbox inbox,IReadOnlyList<RoundView.Session> seats,string title,bool continuing)
    {
        InitializeComponent();
        this.continuing=continuing;
        Heading.Text="会外求助　·　"+title;
        Notice.Text="来源身份未核实，目标名称只是提示。请核对问题和收件席。外部命令只能查询状态。"+
            (inbox.Invalid>0?$"　{inbox.Invalid} 份异常记录无法读取，未处理。":"");
        Recipient.ItemsSource=seats.Select((seat,i)=>new TargetSeat(seat.Key,
            $"{i+1:00}　{seat.Label} · {seat.Id[^6..]} · {seat.Title.Replace('\r',' ').Replace('\n',' ')}",seat.Detail)).ToArray();
        Proposals.ItemsSource=inbox.Items;
        EmptyList.Visibility=inbox.Items.Length==0?Visibility.Visible:Visibility.Collapsed;
        if(inbox.Items.Length>0) Proposals.SelectedIndex=0;
        else ShowEntry();
    }
    private void ShowEntry()
    {
        var item=Selected;
        Recipient.SelectedIndex=-1;
        Identity.Text="";
        Identity.ToolTip=null;
        Meta.Text=item==null?"在原会话中提交草案":
            $"{item.Label}　{item.Time} 提交"+(item.Status=="pending"?$"　{item.Expiry} 到期":"");
        Meta.ToolTip=item?.HelpId;
#if YUAN_PORTABLE
        const string node=@".\runtime\node\node.exe";
#else
        const string node="node";
#endif
        Target.Text=item==null?"从圆桌根目录运行":"目标提示　"+item.To;
        Target.ToolTip=item?.To;
        Question.Text=item?.Text??$"""
            {node} tools/yt.mjs ask --to "设计" --text "请评估这份交互方案"

            {node} tools/yt.mjs meet --to "设计和程序" --text "请讨论两种方案的取舍"

            使用 status 和返回的完整编号查询状态。新草案在重新打开收件箱时显示。收件箱不自动转发。
            """;
        RecipientHint.Text=IsMeeting?"选择最后接收所有意见、作一次归纳的原会话":"由你选择本桌接收席位";
        Preview.Content=IsMeeting?"选择咨询成员…":"预览一次咨询";
        Recipient.IsEnabled=Pending && !(IsMeeting && continuing);
        Decline.IsEnabled=Pending;
        Preview.IsEnabled=false;
        Footer.Text=IsMeeting?(continuing?"本桌有暂停中的讨论，处理后再开启短会。":
            "新桌仅分享本次问题及短会发言。下一步选咨询成员，再核对名单和调用次数。"):
            "只发本次问题，不补发旧记录。"+
            (continuing?"占用暂停中讨论的 1 次发言，沿用本轮时限。":"确认后可能消耗一次调用。")+
            "需要文件交付时，请由你另建编号请求。";
    }
    private void SelectItem(object sender,SelectionChangedEventArgs e)=>ShowEntry();
    private void SelectRecipient(object sender,SelectionChangedEventArgs e)
    {
        var seat=Recipient.SelectedItem as TargetSeat;
        Identity.Text=seat?.Detail.Replace('\n',' ')??"";
        Identity.ToolTip=seat?.Detail;
        Preview.IsEnabled=Pending && Recipient.IsEnabled && seat!=null;
    }
    private void DeclineClicked(object sender,RoutedEventArgs e)
    {
        if(Selected==null || MessageBox.Show(this,$"拒绝 {Selected.ShortId}？所有桌都不能再发送这份求助。","拒绝求助",
           MessageBoxButton.YesNo,MessageBoxImage.Question,MessageBoxResult.No)!=MessageBoxResult.Yes) return;
        Reject=true;
        DialogResult=true;
    }
    private void RequestsClicked(object sender,RoutedEventArgs e)
    {
        OpenRequests=true;
        DialogResult=true;
    }
    private void PreviewClicked(object sender,RoutedEventArgs e)
    {
        if(Pending && Recipient.IsEnabled && Recipient.SelectedItem!=null) DialogResult=true;
        else ShowEntry();
    }
}
