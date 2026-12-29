using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Threading;

namespace YuanTable;

public partial class RoundView
{
    private readonly MentionSearch mentionSearch=new();
    private readonly MentionPopupControl mentionView=new();
    private readonly Popup mentions=new() { Placement=PlacementMode.Top,Focusable=false,StaysOpen=true,AllowsTransparency=true };
    private record MentionTarget(int Seat,string Key,string Label);
    private record MentionRange(string Desk,string Scope,int Start,int End,string Text,MentionTarget[] Choices);
    private MentionRange? mentionRange;
    private int mentionIndex,mentionRevision;

    private void DismissMentions()
    {
        mentionRevision++;
        mentionRange=null;
        mentions.IsOpen=false;
        mentions.PlacementTarget=null;
    }
    private void ScheduleMentions(TextBox box)
    {
        if(box!=WritingBox || !box.IsKeyboardFocused || restoringDraft || loadingChannel || quickLoading) return;
        // SelectionChanged and TextChanged may arrive in either order. Layout
        // must have a valid text view before mapping the caret to a popup.
        int revision=++mentionRevision;
        Dispatcher.InvokeAsync(()=>{
            if(revision==mentionRevision) UpdateMentions(box);
        },DispatcherPriority.Loaded);
    }
    private static int MentionStart(string text,int caret)
    {
        for(int i=caret-1;i>=0 && i>=caret-65;i--) {
            char ch=text[i];
            if(ch is '@' or '＠') {
                if(i>0 && (char.IsAsciiLetterOrDigit(text[i-1]) || text[i-1] is '_' or '.' or '@' or '＠')) return -1;
                return i;
            }
            if(char.IsWhiteSpace(ch) || ch is '，' or ',' or ':' or '：' or '、') break;
        }
        return -1;
    }
    private void UpdateMentions(TextBox box)
    {
        if(!box.IsKeyboardFocused || !box.IsVisible || box.IsReadOnly || !Body.IsEnabled || peer==null ||
           box!=WritingBox || composingBox!=null || box.SelectionLength!=0 || edit!=null || busy) {
            DismissMentions();
            return;
        }
        int end=box.CaretIndex,at=MentionStart(box.Text,end);
        if(at<0) { DismissMentions();return; }
        var rect=box.GetRectFromCharacterIndex(end);
        if(rect.IsEmpty || rect.Top>box.ActualHeight || rect.Bottom<0) { DismissMentions();return; }
        var query=box.Text[(at+1)..end];
        var candidates=chosen.Select((s,i)=>new MentionTarget(i+1,s.Key,s.Label??s.Engine??s.Title))
            .Where(s=>mentionSearch.Matches(s.Label,s.Seat,query)).ToArray();
        if(mentionSearch.Unavailable) WritingTip.Text="系统拼音不可用，请输入成员名或席号";
        mentionRange=new(peer,WritingScope,at,end,box.Text,candidates);
        mentionIndex=0;
        CancelHold();
        mentions.Child=mentionView;
        mentions.PlacementTarget=box;
        mentions.PlacementRectangle=rect;
        ShowMentions();
        mentions.IsOpen=true;
    }
    private void ShowMentions()
    {
        if(mentionRange is not { } range) return;
        mentionView.SetItems(range.Choices.Select(s=>$"{s.Label}　·　席 {s.Seat}").ToArray(),mentionIndex);
    }
    private bool MentionKey(KeyEventArgs e)
    {
        if(!mentions.IsOpen || mentionRange is not { } range) return false;
        if(e.Key==Key.Escape) { e.Handled=true; DismissMentions();return true; }
        if(Keyboard.Modifiers!=ModifierKeys.None) {
            if(e.Key==Key.Enter) DismissMentions();
            return false;
        }
        if(e.Key is not (Key.Tab or Key.Enter or Key.Up or Key.Down)) return false;
        e.Handled=true;
        int count=range.Choices.Length;
        if(count==0) { DismissMentions();return true; }
        if(e.Key is Key.Up or Key.Down) {
            mentionIndex=(mentionIndex+(e.Key==Key.Down?1:count-1))%count;
            ShowMentions();
        } else if(!e.IsRepeat) ChooseMention(mentionIndex);
        return true;
    }
    private void ChooseMention(int index)
    {
        var range=mentionRange;
        DismissMentions();
        var box=WritingBox;
        if(range==null || index<0 || index>=range.Choices.Length || range.Desk!=peer || range.Scope!=WritingScope ||
           !box.IsKeyboardFocused || box.CaretIndex!=range.End || box.Text!=range.Text || box.SelectionLength!=0) return;
        var target=range.Choices[index];
        if(chosen.ElementAtOrDefault(target.Seat-1)?.Key!=target.Key) return;
        WriteMention(box,target.Key,range.Start,range.End-range.Start);
    }
    private void InsertMention(string key)
    {
        var box=WritingBox;
        WriteMention(box,key,box.SelectionStart,box.SelectionLength);
    }
    private void WriteMention(TextBox box,string key,int start,int length)
    {
        int index=chosen.FindIndex(s=>s.Key==key);
        if(index<0 || !MayMention(box)) return;
        var label=chosen[index].Label;
        // Ambiguous, numeric and missing labels cannot silently select a different seat.
        string text="@"+label+" ";
        if(string.IsNullOrWhiteSpace(label) || char.IsAsciiDigit(label[0]) || !Address(text,chosen).Keys.SequenceEqual([key]))
            text="@"+(index+1)+" ";
        if(!Address(text,chosen).Keys.SequenceEqual([key])) {
            Status.Text="席号与成员名冲突，请先核对本桌成员。";
            return;
        }
        if(box.MaxLength>0 && box.Text.Length-length+text.Length>box.MaxLength) {
            Status.Text="输入框剩余字数不足，未替换原文。";
            return;
        }
        box.Focus();
        box.Select(start,length);
        box.SelectedText=text;
        box.CaretIndex=start+text.Length;
        DismissMentions();
    }
    private bool MayMention(TextBox box)=>!busy && peer!=null && Body.IsEnabled && edit==null && chosen.Count>0 &&
        composingBox==null && !box.IsReadOnly && box.IsVisible;
    private void AtClicked(object sender,RoutedEventArgs e)
    {
        var box=WritingBox;
        if(!MayMention(box)) return;
        int at=box.SelectionStart;
        var prefix=at>0 && !char.IsWhiteSpace(box.Text[at-1])?" @":"@";
        if(box.MaxLength>0 && box.Text.Length-box.SelectionLength+prefix.Length>box.MaxLength) return;
        box.Focus();
        box.SelectedText=prefix;
        box.CaretIndex=at+prefix.Length;
        ScheduleMentions(box);
    }
}
