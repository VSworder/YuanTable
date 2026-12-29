using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace YuanTable;

internal record MeetingScope(string[] Seats,int Limit,bool Wake);
internal record ConsultationSetting(string[] Seats,int Limit);

internal partial class MeetingWindow : Window
{
    private readonly bool external;
    private bool updating;
    internal MeetingScope? Selection {get;private set;}
    internal MeetingWindow(IReadOnlyList<RoundView.Session> seats,string owner,bool external,MeetingScope? previous=null,
        bool taskSettings=false)
    {
        InitializeComponent();
        this.external=external;
        var seat=seats.Single(s=>s.Key==owner);
        Heading.Text=external?"选择咨询成员　·　回传给 "+seat.Label:"允许 "+seat.Label+" 按需发起一次短会";
        Scope.Text=external?"按本桌顺序逐席咨询，最后请收件席归纳一次。外部来源未核实，请亲自核对名单。":
            "仅本次任务生效。发起席可自行拟一条任务范围内、可共享的问题（最多 800 字），从勾选的成员里挑人和排序。发起后不再逐席询问你。";
        TaskOptions.Visibility=external?Visibility.Collapsed:Visibility.Visible;
        Remove.Visibility=previous!=null && !external?Visibility.Visible:Visibility.Collapsed;
        if(taskSettings) {
            Title="本桌任务短会";
            Heading.Text=seat.Label+" 执行任务时可以请教谁？";
            Scope.Text="只用于本桌新派发的任务，每个任务最多一次，预览时可关闭。成员、绑定或称呼变化后失效。回执异常请到工作台核对。原窗口短讯请到通讯录查看。";
            Wake.Visibility=Visibility.Collapsed;
            Preview.Content="保存本桌设置";
            Remove.Content="关闭本席任务短会";
        }
        foreach(var (s,index) in seats.Select((s,i)=>(s,i))) {
            if(s.Key==owner) continue;
            var row=new StackPanel{Margin=new Thickness(8,0,0,0)};
            row.Children.Add(new TextBlock{Text=$"{index+1:00}　{s.Label}  ·  {s.Engine}",FontWeight=FontWeights.SemiBold});
            row.Children.Add(new TextBlock{Text=s.Title+"　·　"+s.Id[Math.Max(0,s.Id.Length-6)..],
                Foreground=(Brush)FindResource("Muted"),TextWrapping=TextWrapping.Wrap,Margin=new Thickness(0,4,0,0)});
            var box=new CheckBox{Tag=s.Key,Content=row,ToolTip=s.Detail,Foreground=(Brush)FindResource("Ink"),
                IsChecked=previous?.Seats.Contains(s.Key)==true,IsEnabled=s.Problem==null,Margin=new Thickness(12,10,14,10),
                VerticalContentAlignment=VerticalAlignment.Center};
            System.Windows.Automation.AutomationProperties.SetName(box,$"邀请 {s.Label}，{s.Title}");
            box.Checked+=MembersChanged;
            box.Unchecked+=MembersChanged;
            Rows.Children.Add(box);
        }
        Wake.IsChecked=previous?.Wake==true;
        UpdateLimit(previous?.Limit??1);
    }

    private string[] Selected()=>Rows.Children.OfType<CheckBox>()
        .Where(c=>c.IsChecked==true && c.IsEnabled).Select(c=>(string)c.Tag).ToArray();
    private void MembersChanged(object sender,RoutedEventArgs e)=>UpdateLimit(Limit.SelectedItem as int? ?? 1);
    private void LimitChanged(object sender,SelectionChangedEventArgs e)=>RefreshCount();
    private void WakeChanged(object sender,RoutedEventArgs e)=>RefreshCount();
    private void UpdateLimit(int previous)
    {
        updating=true;
        var count=Selected().Length;
        Limit.ItemsSource=Enumerable.Range(1,count).ToArray();
        Limit.SelectedIndex=Math.Min(count,previous)-1;
        Limit.IsEnabled=count>1;
        updating=false;
        RefreshCount();
    }
    private void RefreshCount()
    {
        if(updating || Count==null) return;
        var n=Selected().Length;
        var max=external?n:Limit.SelectedItem as int? ?? 0;
        Preview.IsEnabled=max>0 && max<=n;
        Count.Text=!Preview.IsEnabled?"请至少选择一位成员。":external?
            $"咨询 {n} 次 ＋ 回传 1 次，共 {n+1} 次。原桌内容不会带入新桌。":
            $"可选 {n} 席，短会最多额外 {max+(Wake.IsChecked==true?1:0)} 次。取回意见不消耗额外调用。";
    }
    private void RemoveClicked(object sender,RoutedEventArgs e)
    {
        Selection=null;
        DialogResult=true;
    }
    private void PreviewClicked(object sender,RoutedEventArgs e)
    {
        var keys=Selected();
        if(keys.Length<1 || !Preview.IsEnabled) return;
        Selection=new(keys,external?keys.Length:(int)Limit.SelectedItem,external || Wake.IsChecked==true);
        DialogResult=true;
    }
}
