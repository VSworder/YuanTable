using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace YuanTable;

public partial class RoundView
{
    private bool bulletinOpen;
    private void PaneClicked(object sender,RoutedEventArgs e)
    {
        if(peer==null || edit!=null || !Body.IsEnabled || BoardExpanded) return;
        bulletinOpen=sender!=OptionsTab;
        settingsOpen=true;
        LayoutDesks();
        BoardButtons();
    }

    private void UpdateDeskPane()
    {
        bool live=peer!=null && edit==null && !BoardExpanded;
        if(!live || !settingsOpen) bulletinOpen=false;
        var bulletin=live && bulletinOpen;
        PaneTabs.Visibility=Shown(live);
        ShowBulletin.Visibility=Shown(live && !settingsOpen);
        BulletinHost.Visibility=Shown(bulletin);
        Chooser.Visibility=Shown(!bulletin);
        if(!live) return;
        BulletinTab.Style=(Style)FindResource(bulletin?"ActiveTab":"ModeTab");
        OptionsTab.Style=(Style)FindResource(!bulletin?"ActiveTab":"ModeTab");
        OptionsTab.Content=mode=="execute"?"本桌任务":"本桌设置";
        if(bulletin) SettingsToggle.Content="收起侧栏";
    }

    private void UpdateStepStrip()
    {
        bool execute=peer!=null && edit==null && mode=="execute";
        bool uncertain=pending && !Active || executions.Any(job=>!job.Active) || sideChats.Any(c=>!c.Active);
        AttentionStrip.Visibility=Shown(peer!=null && edit==null && (uncertain || dispatchPaused));
        if(AttentionStrip.Visibility==Visibility.Visible) {
            var notes=new List<string>();
            if(uncertain) notes.Add("回执待核对 · 请先查看原窗口与投递记录，勿重发。");
            if(dispatchPaused) notes.Add("已暂停派发 · 已送达的任务可能仍在执行。");
            AttentionText.Text=string.Join(" ",notes);
        }
        StepStrip.Visibility=Shown(execute && !BoardExpanded);
        if(!execute) return;
        var plan=planSummary;
        bool review=plan is {Result:"due" or "shelved"} or {Waiting:>0};
        var current=plan is {Result:"passed"}?StepFinish:review?StepReview:
            plan is {Stage:"active"} || Active || pending?StepRun:StepPlan;
        foreach(var step in new[]{StepPlan,StepRun,StepReview,StepFinish}) {
            step.Foreground=(Brush)FindResource(step==current?"Mint":"Muted");
            step.FontWeight=step==current?FontWeights.SemiBold:FontWeights.Normal;
        }
        StepCaption.Text=plan==null
            ?(Active || pending?"单次任务 · 在本桌任务中查看进展":"多人协作可先从决定带入目标，核对预算与分工")
            :planProgress.Text;
        StepAction.Content=plan switch {
            {Result:"passed"}=>"查看结案",
            {Result:"due" or "shelved"}=>"审阅成果",
            {Waiting:>0}=>"核对节点",
            {Stage:"draft"}=>"继续计划",
            null=>"新建计划",
            _=>"查看计划"
        };
        StepAction.IsEnabled=client!=null && !busy && !readOnly && !uncertain && Body.IsEnabled && (!Active || Parallel);
        StepAction.ToolTip="打开计划核对详情，派发、验收、结束和合并分别确认";
        // The composer also occupies the narrow column when the board is expanded.
        // Exactly one persistent plan action belongs to the visible layout.
        cooperation.Visibility=Shown(BoardExpanded);
        planProgress.Visibility=Shown(BoardExpanded && plan!=null);
        if(!BoardExpanded) Sub.Text=plan==null?"单次交付用「派任务」，改方向用「指令」":"聊天仅讨论 · 改方向请切到指令";
        if(editRows.Any(row=>row.CanCheck) || workBoard.Any(row=>row.Cycle)) ExecutionTools.IsExpanded=true;
    }

    private async void StageActionClicked(object sender,RoutedEventArgs e)
    {
        if(!StepAction.IsEnabled || !Body.IsEnabled || peer==null || mode!="execute") return;
        var card=planSummary?.Result is "due" or "shelved" or "passed"?latestOutcome:null;
        await ShowPlanAsync(card);
    }
}
