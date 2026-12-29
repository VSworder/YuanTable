using System.Text.Json;
using System.Windows;
using System.Windows.Input;

namespace YuanTable;

public partial class RoundView
{
    private bool WorkOpen=>WorkPanel.Visibility==Visibility.Visible;
    private RoundWorkPanel.WorkStatus[] workBoard=[];
    private void CloseWork()
    {
        if(WorkOpen) {WorkPanel.RememberDraft();ScheduleWorkDraft();}
        WorkPanel.Visibility=Visibility.Collapsed;
        Buttons();
        FocusComposer();
    }

    private void JumpPost(int number)
    {
        CloseWork();
        var post=Feed.Items.Cast<Post>().FirstOrDefault(p=>p.Number==number);
        if (post==null) {
            Status.Text="当前圆桌中找不到这条原话。";
            return;
        }
        Feed.UpdateLayout();
        if (Feed.ItemContainerGenerator.ContainerFromItem(post) is FrameworkElement row) {
            Scroll.ScrollToVerticalOffset(row.TransformToAncestor(Feed).Transform(new Point()).Y);
            Status.Text=$"原话 #{post.Number}　{post.Speaker}";
        } else Status.Text=$"暂时无法定位原话 #{number}。";
    }

    private async Task<RoundWorkPanel.Snapshot> ReadWorkAsync()=>
        (await client!.SendAsync(new {op="round.work",peer})).Deserialize<RoundWorkPanel.Snapshot>(options)!;

    private void OpenWork(string tab)=>_=Run(()=>OpenWorkAsync(tab));
    private async Task OpenWorkAsync(string tab,string? select=null)
    {
        if(peer==null || Active && !Parallel || edit!=null || Review.Visibility==Visibility.Visible) return;
        var data=await ReadWorkAsync();
        RoundWorkPanel.Source[] Sources()=>Feed.Items.Cast<Post>().Where(p=>!p.Withdrawn && !p.Private)
            .Select(p=>new RoundWorkPanel.Source(p.Number,p.Author,p.Speaker,p.Text)).Reverse().ToArray();
        var callbacks=new RoundWorkPanel.Callbacks(CloseWork,JumpPost,
            (work,policy,repo,review)=>RunOnPanel(()=>PreviewWork(work,policy,repo,review)),
            (command,select)=>RunOnPanel(async()=>{
                var state=await Request(command);
                Render(state,true);
                try { WorkPanel.Saved(await ReadWorkAsync(),Sources(),select,state.Phase,executions); }
                catch(Exception e) {
                    CloseWork();
                    throw new InvalidOperationException(state.Phase+" 已保存，刷新失败。请重新打开工作台。",e);
                }
            }),
            ()=>RunOnPanel(async()=>{
                await ChangeModeAsync("execute");
                WorkPanel.SetMode(mode);
            }),
            decision=>RunOnPanel(async()=>{
                CloseWork();
                await PrepareDecision(decision.Number,decision.Text);
            }));
        WorkPanel.ShowTable(peer,deskTitle,tab,data,chosen.ToArray(),Sources(),readOnly || activeDiscussionCard!=null || pending && !Parallel,
            callbacks,executions,editRows,workBoard,select);
        WorkPanel.Visibility=Visibility.Visible;
        Buttons();
        _=Dispatcher.InvokeAsync(()=>Keyboard.Focus(WorkPanel));
    }

    private void RunOnPanel(Func<Task> action)=>_=Run(async()=>{
        if(!WorkOpen || peer==null || readOnly || !Parallel && (Active || pending)) return;
        try { await action(); }
        catch(Exception e) {
            if(!WorkOpen) throw;
            WorkPanel.ShowError(e.Message);
        }
    });
}
