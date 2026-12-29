using System.Windows;
using System.Windows.Controls;

namespace YuanTable;

public partial class NavRailControl : UserControl
{
    public NavRailControl()=>InitializeComponent();

    internal void ShowAlerts(int count)
    {
        AlertCount.Text=count>99?"99+":count.ToString();
        AlertBadge.Visibility=count>0?Visibility.Visible:Visibility.Collapsed;
        GlobalDesk.ToolTip=count>0?$"工作台 · {count} 项待处理，点击查看原桌":"查看所有圆桌的待办、进度和异常";
    }
}
