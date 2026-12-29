using System.Globalization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Data;

namespace YuanTable;

public sealed class SkippedParticipantConverter : IMultiValueConverter
{
    public object Convert(object[] values,Type targetType,object parameter,CultureInfo culture)=>
        values is [string key,IReadOnlySet<string> selected] && !selected.Contains(key);

    public object[] ConvertBack(object value,Type[] targetTypes,object parameter,CultureInfo culture)=>
        throw new NotSupportedException();
}

public partial class RoundView
{
    // Sequence is still the only saved list. This projection updates existing
    // seat buttons without rebuilding the roster or losing keyboard focus.
    private static readonly DependencyPropertyKey AutoParticipantsKey=DependencyProperty.RegisterReadOnly(
        nameof(AutoParticipants),typeof(IReadOnlySet<string>),typeof(RoundView),new PropertyMetadata());
    public static readonly DependencyProperty AutoParticipantsProperty=AutoParticipantsKey.DependencyProperty;
    public IReadOnlySet<string>? AutoParticipants=>(IReadOnlySet<string>?)GetValue(AutoParticipantsProperty);

    private void UpdateAutoSettings()
    {
        if(!IsInitialized) return;
        if(peer==null || edit!=null || mode=="execute") {
            if(AutoParticipants!=null) ClearValue(AutoParticipantsKey);
            return;
        }
        AgendaModeText.Text=Automatic?"自动接话":PauseEach.IsChecked==true?"逐席暂停":"固定顺序";
        string[] keys;
        try { keys=OrderKeys(false); }
        catch(InvalidOperationException) { keys=[]; }
        bool malformed=keys.Length==0 || Automatic && keys.Distinct().Count()!=keys.Length;
        // A manual draft with a typo must remain editable after changing mode.
        // Never silently replace an ambiguous or narrow selection with all seats.
        ManualSequence.Visibility=Shown(!Automatic || malformed || Sequence.IsKeyboardFocusWithin);
        if(!Automatic || malformed) {
            if(AutoParticipants!=null) ClearValue(AutoParticipantsKey);
        } else if(AutoParticipants?.SetEquals(keys)!=true)
            SetValue(AutoParticipantsKey,keys.ToHashSet());

        ParticipationText.Text=malformed?"请核对名单":
            !Automatic ? (PauseEach.IsChecked==true?"本次只问一席":$"共 {keys.Length} 次"):
            keys.Length<2?"请再加入一席":
            keys.Length==chosen.Count?"全桌参与":$"已选 {keys.Length}/{chosen.Count} 席";
        ParticipationText.ToolTip=malformed?"请在高级设置中核对发言名单":
            Automatic?"点成员旁的「跳过」排除该席，点「加入」恢复。只问一人请点「点名」。":Sub.Text;
    }

    private void ParticipationClicked(object sender,RoutedEventArgs e)
    {
        if(sender is not Button {Tag:string key} button || !button.IsEnabled || !Order.IsEnabled ||
           peer==null || edit!=null || mode=="execute" || !chosen.Any(s=>s.Key==key)) return;
        CancelHold();
        // A stale skip button must never re-add an excluded member.
        if(button.CommandParameter is not string expected) {
            if(!Automatic || AutoParticipants?.Contains(key)==true) SkipSeatClicked(sender,e);
            else Status.Text="请在高级设置核对发言名单。";
            return;
        }
        if(!Automatic || key!=expected || AutoParticipants is not { } selected || selected.Contains(key)) return;
        try {
            var keys=OrderKeys(false);
            if(selected.SetEquals(keys) && keys.Distinct().Count()==keys.Length)
                SetOrder(keys.Append(key),false);
        } catch(InvalidOperationException ex) { Status.Text=ex.Message; }
    }
}
