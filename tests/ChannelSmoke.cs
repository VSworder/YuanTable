using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;

namespace YuanTable;

// Runs only in the isolated desktop smoke process. Inject previews rather
// than confirming a send or relying on any installed agent or live session.
public partial class RoundView
{
    internal void CheckChannels()
    {
        static void Check(bool ok,string message) { if(!ok) throw new IOException(message); }
        var a=chosen[0];
        var b=chosen[1];
        Check(channel==Channel.Chat && channelEditor.Visibility==Visibility.Visible &&
            ExecutionChannels.Visibility==Visibility.Visible && ExecuteBar.Visibility==Visibility.Collapsed &&
            recipients.Text.Contains("空闲"),"Execution must open to chat");
        channelText.Text="请看一下设计";
        AddressChannel(a.Key);
        var text=channelText.Text;
        var pins=Address(text,chosen);
        Check(pins.Keys.SequenceEqual([a.Key]) && channelPreview.IsEnabled,"Chat did not keep selected seat");
        var response=new ChannelPreview("preview",pins.Goal,
            [new(a.Key,a.Label!,"exec",a.Cwd,null,null,null,false,null)],"batch",[],false);
        void Show(ChannelPreview data)=>ShowChannelPreview(JsonSerializer.SerializeToElement(data),pins.Goal,pins.Keys,null);
        try {
            Show(response with { Targets=[response.Targets[0] with {Key=b.Key,Label=b.Label!}] });
            throw new IOException("Preview silently changed chat recipient");
        } catch(InvalidDataException) { }
        Show(response);
        Buttons();
        Check(Confirm.IsEnabled && Details.Text.Contains("最多调用 1 次") && Details.Text.Contains(a.Id) &&
            !Details.Text.Contains(b.Id) && Details.Text.Contains("本桌公开"),"Incorrect chat scope or cost");
        CancelClicked(this,new RoutedEventArgs());
        var queued=new WaitItem("wait",a.Key,a.Label!,"等待前一个任务","chat",1,BatchId:"batch");
        var local=JsonSerializer.SerializeToElement(new { posts=Array.Empty<Post>(),waiting=new[]{queued} }).Deserialize<State>(options)!;
        CurrentChannelDraft.Batch="batch";
        RefreshChannels(local);
        Buttons();
        Check(!channelPreview.IsEnabled && channelText.Text==text,"Queued message consumed, or available to send twice");
        RefreshChannels(local with {Waiting=[]});
        Buttons();
        Check(channelPreview.IsEnabled && channelText.Text==text,"Cancelled queue lost chat draft");
        CurrentChannelDraft.Batch="batch";
        channelText.Text="另一条待发";
        var sent=((Post)Feed.Items[0]) with {Author="user",BatchId="batch"};
        RefreshChannels(local with {Posts=[sent],Waiting=[]});
        Check(channelText.Text=="另一条待发","Late receipt cleared a new chat draft");
        channelText.Text=text;
        CurrentChannelDraft.Batch="batch";
        RefreshChannels(local with {Posts=[sent],Waiting=[]});
        Check(channelText.Text=="","Matching question did not consume its own draft");
        channelText.Text=text;
        var old=executions;
        Execution work=new("task",b.Key,b.Label!,"task","仅验证预览","工作中",true,false,null,3,null,true);
        SetExecutions([work]);
        boardSelection=3;
        SwitchChannel(Channel.Directive);
        Check(channelText.Text=="" && recipients.Text.Contains("#3"),"Missing selected directive target");
        channelText.Text="暂停检查";
        var directive=new ChannelPreview("proof",channelText.Text,
            [new(b.Key,b.Label!,null,null,null,work.Id,3,true,"")],null,null,false);
        ShowChannelPreview(JsonSerializer.SerializeToElement(directive),channelText.Text,[],work);
        Buttons();
        Check(Confirm.IsEnabled && Details.Text.Contains("不增加模型调用") &&
            Details.Text.Contains(work.Goal),"Missing directive permission or task scope");
        SetExecutions([work with {Id="changed"}]);
        Check(!CanSendChannel(channelReview!),"A changed task accepted a stale directive");
        SetExecutions([]);
        CancelClicked(this,new RoutedEventArgs());
        Check(!channelPreview.IsEnabled,"A finished task became a broadcast");
        boardSelection=null;
        ChannelButtons();
        Check(!channelPreview.IsEnabled && clearRecipient.Visibility==Visibility.Visible,
            "Lost selection silently widened directive scope");
        clearRecipient.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        SetExecutions([work]);
        ShowChannelPreview(JsonSerializer.SerializeToElement(directive with { Broadcast=true }),channelText.Text,[],null);
        Check(ReviewTitle.Text.Contains("全部执行任务") && Details.Text.Contains("#3"),"Broadcast did not enumerate recipients");
        CancelClicked(this,new RoutedEventArgs());
        dispatchPaused=true;
        Buttons();
        Check(channelPreview.IsEnabled && !ChatMode.IsEnabled,"Pause must keep steering available and prevent a mode change");
        SwitchChannel(Channel.Chat);
        Check(channelText.Text==text && !channelPreview.IsEnabled,"Chat draft lost or pause bypassed");
        ActivateQuickOrders();
        QuickInput.Text="@1 新任务";
        Check(!QuickPreview.IsEnabled,"Paused dispatch allowed a new task");
        dispatchPaused=false;
        SwitchChannel(Channel.Directive);
        Check(channelText.Text=="暂停检查","Directive draft lost");
        channelText.Clear();
        SwitchChannel(Channel.Chat);
        channelText.Clear();
        sideChats=[new("one",a.Key,a.Label!,5,"待核对",false,"batch"),new("two",b.Key,b.Label!,5,"待核对",false,"batch")];
        RenderSideChats();
        inspectingExecution=true;
        skip="one";
        Check(CanDismiss && sideRows.Children.Count==2,"Grouped side chat lost a receipt");
        sideChats=[sideChats[1]];
        Check(!CanDismiss,"Receipt changed to another seat in the same batch");
        inspectingExecution=false;
        skip=null;
        sideChats=[];
        RenderSideChats();
        SetExecutions(old);
        ActivateQuickOrders();
        Check(QuickInput.Text=="@1 新任务","Task draft lost on channel switch");
        QuickInput.Clear();
        Buttons();
    }
}
