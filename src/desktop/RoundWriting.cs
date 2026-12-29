using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;

namespace YuanTable;

public partial class RoundView
{
    // Enlarge the same editor. A second copy of the draft, undo stack or
    // selection would let a delayed text event write into a different desk.
    private bool writingExpanded;
    private double? writingHeight;
    private TextBox? composingBox;
    private (string? Peer,string Scope) writingContext;
    private TextBox WritingBox=>mode!="execute"?Draft:channel==Channel.Task?QuickInput:channelText;
    private string WritingScope=>mode=="execute"?mode+channel:mode;
    private bool EditorComposing(TextBox box,KeyEventArgs key)=>
        key.Key==Key.ImeProcessed || box==composingBox || box==Draft && imeActive;

    private void InitWritingArea()
    {
        foreach(var box in new[]{Draft,QuickInput,channelText}) {
            box.Style=(Style)FindResource("RoundTextBox");
            box.FontSize=15;
            box.Padding=new Thickness(11,8,11,8);
            TextBlock.SetLineHeight(box,22);
            box.VerticalContentAlignment=VerticalAlignment.Top;
            box.VerticalScrollBarVisibility=ScrollBarVisibility.Auto;
            box.TextChanged+=(_,_)=>{
                if(box!=WritingBox) return;
                UpdateWritingTools();
                ScheduleMentions(box);
            };
            box.SelectionChanged+=(_,_)=>ScheduleMentions(box);
            box.LostKeyboardFocus+=(_,_)=>{
                if(composingBox==box) composingBox=null;
                DismissMentions();
            };
            TextCompositionManager.AddPreviewTextInputStartHandler(box,(_,_)=>{
                composingBox=box;
                CancelHold();
                DismissMentions();
            });
            TextCompositionManager.AddPreviewTextInputHandler(box,(_,_)=>{
                if(composingBox==box) composingBox=null;
            });
        }
        ComposerGrip.DragStarted+=(_,_)=>{ CancelHold(); DismissMentions(); };
        ComposerGrip.DragDelta+=(_,e)=>{
            if(writingExpanded || Body.ActualHeight<1) return;
            // The thumb moves during layout. Measure against its current
            // top position, rather than accumulating each mouse delta.
            writingHeight=Math.Clamp(WritingBox.ActualHeight-e.VerticalChange,64,ManualLimit);
            LayoutWritingArea();
        };
        ComposerGrip.MouseDoubleClick+=(_,e)=>{
            if(e.ChangedButton!=MouseButton.Left) return;
            e.Handled=true;
            writingHeight=null;
            LayoutWritingArea();
        };
        PreviewKeyDown+=WritingKeyDown;
        ConversationHeader.SizeChanged+=(_,e)=>{if(e.HeightChanged) LayoutWritingArea();};
        mentionView.Chosen+=ChooseMention;
        IsVisibleChanged+=(_,_)=>{if(!IsVisible) ResetWritingArea();};
        // Also close a popup on loss of OS focus if WPF keeps logical focus.
        Loaded+=OnWritingLoaded;
        Unloaded+=OnWritingUnloaded;
    }

    private Window? writingWindow;
    private void OnWritingLoaded(object sender,RoutedEventArgs e)
    {
        if(writingWindow!=null || Window.GetWindow(this) is not { } window) return;
        writingWindow=window;
        window.Deactivated+=OnWritingDeactivated;
        window.LocationChanged+=OnWritingMoved;
    }
    private void OnWritingUnloaded(object sender,RoutedEventArgs e)
    {
        if(writingWindow==null) return;
        writingWindow.Deactivated-=OnWritingDeactivated;
        writingWindow.LocationChanged-=OnWritingMoved;
        writingWindow=null;
        ResetWritingArea();
    }
    private void OnWritingMoved(object? sender,EventArgs e)=>DismissMentions();
    private void OnWritingDeactivated(object? sender,EventArgs e)
    {
        CancelHold();
        DismissMentions();
        enterDown=false;
    }
    private void ResetWritingArea()
    {
        CancelHold();
        DismissMentions();
        composingBox=null;
        if(writingExpanded) SetExpanded(false,false);
    }

    private void WritingKeyDown(object sender,KeyEventArgs e)
    {
        if(!Body.IsEnabled || peer==null || edit!=null) return;
        var box=WritingBox;
        if(EditorComposing(box,e)) { CancelHold();return; }
        if(MentionKey(e)) return;
        if(e.Key==Key.Escape && writingExpanded ||
           e.Key==Key.E && Keyboard.Modifiers==(ModifierKeys.Control|ModifierKeys.Shift) &&
           WritingTools.Visibility==Visibility.Visible && (box.IsKeyboardFocused || writingExpanded)) {
            e.Handled=true;
            if(!e.IsRepeat) SetExpanded(!writingExpanded,true);
        }
    }
    private void ExpandClicked(object sender,RoutedEventArgs e)
    {
        if(!Body.IsEnabled || WritingTools.Visibility!=Visibility.Visible || composingBox!=null) return;
        SetExpanded(!writingExpanded,true);
    }
    private void SetExpanded(bool open,bool refocus)
    {
        CancelHold();
        DismissMentions();
        var box=WritingBox;
        var key=(peer,WritingScope);
        var offset=box.VerticalOffset;
        var start=box.SelectionStart;
        var length=box.SelectionLength;
        writingExpanded=open;
        LayoutWritingArea();
        if(!refocus) return;
        box.Focus();
        Dispatcher.InvokeAsync(()=>{
            if(key!=(peer,WritingScope) || writingExpanded!=open || !box.IsKeyboardFocused ||
               start!=box.SelectionStart || length!=box.SelectionLength) return;
            box.ScrollToVerticalOffset(offset);
        },DispatcherPriority.Loaded);
    }

    private double ManualLimit=>Math.Max(90,Math.Floor(Body.ActualHeight*.62));
    private void LayoutWritingArea()
    {
        bool visible=peer!=null && edit==null && (mode!="execute" || Parallel || !Active && !pending);
        if(!visible || writingContext!=(peer,WritingScope) || !Body.IsEnabled) {
            writingExpanded=false;
            CancelHold();
            DismissMentions();
        }
        writingContext=(peer,WritingScope);
        WritingTools.Visibility=Shown(visible);
        ComposerGrip.Visibility=Shown(visible && !writingExpanded);
        Grid.SetRow(ComposerFrame,writingExpanded?0:2);
        Grid.SetRowSpan(ComposerFrame,writingExpanded?3:1);
        Grid.SetColumn(ComposerFrame,writingExpanded?0:BoardExpanded?2:1);
        Grid.SetColumnSpan(ComposerFrame,writingExpanded?3:1);
        Panel.SetZIndex(ComposerFrame,writingExpanded?20:0);
        KeyboardNavigation.SetTabNavigation(ComposerFrame,writingExpanded?KeyboardNavigationMode.Cycle:KeyboardNavigationMode.Continue);
        var available=Body.ActualHeight;
        ComposerFrame.MaxHeight=writingExpanded || !visible || available<1?double.PositiveInfinity:
            Math.Max(210,available-Math.Max(130,ConversationHeader.ActualHeight+60));
        ExpandEditor.Content=writingExpanded?"收起  Esc":"⛶  全屏";
        if(!visible) return;
        var box=WritingBox;
        double max=available>0?Math.Max(120,Math.Floor(available*.48)):310;
        // Keep the preview action in reach even with suggestions on short displays.
        double min=Math.Min(mode=="execute" && available is >0 and <610 ? 112 : 150,max);
        var h=writingHeight.HasValue?Math.Clamp(writingHeight.Value,64,ManualLimit):double.NaN;
        if(writingExpanded) h=Math.Max(150,available-(mode=="execute"?235:166));
        box.MinHeight=double.IsNaN(h)?min:0;
        box.MaxHeight=double.IsNaN(h)?max:double.PositiveInfinity;
        box.Height=h;
        bool command=mode=="execute" && channel==Channel.Directive;
        ComposerFrame.BorderBrush=(Brush)FindResource(command?"RoundAmber":"Stroke");
        ComposerFrame.Background=command?DirectiveBackground:(Brush)FindResource("RoundBar");
        ComposerFrame.Padding=writingExpanded?new Thickness(24,16,24,12):new Thickness(BoardExpanded?10:14,0,BoardExpanded?10:14,12);
        UpdateWritingTools();
    }
    private static readonly Brush DirectiveBackground=new SolidColorBrush(Color.FromRgb(34,31,25));
    private void UpdateWritingTools()
    {
        var box=WritingBox;
        AtButton.IsEnabled=!box.IsReadOnly && chosen.Count>0 && !busy;
        WritingCount.Text=box.Text.Length+" 字";
        WritingTip.Text=mode switch {
            "chat"=>"回车上屏 · 空框长按发送 · Shift+回车换行",
            "topic"=>"回车预览议题 · Shift+回车换行",
            _ when channel==Channel.Task=>"开头 @ 选席 · Ctrl+回车预览",
            _ when channel==Channel.Directive=>"单行指令 · 开头 @ 指定成员 · 回车核对",
            _=>"开头 @ 选席 · 回车预览 · Shift+回车换行"
        };
    }
}
