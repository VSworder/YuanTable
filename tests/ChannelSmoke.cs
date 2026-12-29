using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;

namespace YuanTable;

// Runs only in the isolated desktop smoke process. Inject previews rather
// than confirming a send or relying on any installed agent or live session.
public partial class RoundView
{
    internal async Task CheckChannelsAsync()
    {
        CooperationWindow.Smoke();
        static void Check(bool ok,string message) { if(!ok) throw new IOException(message); }
        var a=chosen[0];
        var b=chosen[1];
        var stale=new CooperationWindow.Delivery("任务 2 · 任务执行人 "+b.Label,
            new{kind="task",to=b.Key,stepNo=2,projectId="expired",version=1});
        var warnings=new List<(string Title,string Body)>();
        await ReviewCooperation(peer!,stale,(title,body)=>warnings.Add((title,body)));
        Check(warnings.Count==1 && warnings[0].Title.Contains(deskTitle) && warnings[0].Body.Contains(stale.Subject) &&
            warnings[0].Body.Contains("请重新打开计划核对") && warnings[0].Body.Contains("未发送，未扣次数") &&
            Status.Text.Contains("预览失败") && Review.Visibility!=Visibility.Visible,
            "Failed dispatch preview must raise one warning with the task, cause and delivery state");
        Check(channel==Channel.Chat && channelEditor.Visibility==Visibility.Visible &&
            ExecutionChannels.Visibility==Visibility.Visible && ExecuteBar.Visibility==Visibility.Collapsed &&
            recipients.Text.Contains("空闲"),"Execution must open to chat");
        Check((string)cooperation.Content=="协作计划" && (string)Requests.Tag=="requests" &&
            Requests.IsEnabled && ExecutionChannels.IsAncestorOf(Requests) && planProgress.Visibility==Visibility.Collapsed &&
            StepStrip.Visibility==Visibility.Visible && StepAction.IsEnabled,"Execution entry points");
        SwitchChannel(Channel.Task);
        string savedInput=QuickInput.Text;
        QuickInput.Text="@1 保留这份草稿";
        var planState=JsonSerializer.SerializeToElement(new {posts=Array.Empty<Post>(),mode="execute"}).Deserialize<State>(options)!;
        void ShowPlan(CooperationWindow.SummaryInfo? info) {
            var snapshot=planState with {Selected=chosen.ToArray(),Cooperation=info};
            RefreshChannels(snapshot);
            RefreshQuick(snapshot);
            Buttons();
        }
        var summary=new CooperationWindow.SummaryInfo("draft",0,5,null,0,0,2,null,false);
        ShowPlan(summary);
        ChooseExecutionSeat(b.Key);
        Check(QuickInput.IsReadOnly && QuickInput.Text=="@1 保留这份草稿" && !QuickPreview.IsEnabled &&
            QuickPlanLink.Visibility==Visibility.Visible && QuickPlanLink.IsEnabled && planProgress.Text.Contains("草稿") &&
            (string)cooperation.Content=="协作计划","Plan did not protect existing independent draft");
        ShowPlan(summary with {Stage="active",Used=3,Waiting=1});
        Check(planProgress.Text.Contains("等你验收 1 项") && planProgress.Text.Contains("预算剩余 2 次"),
            "Manual gate lost from execution progress");
        var due=new CooperationWindow.Outcome("stamp","night","提醒","甲",2,"due",1000,[]);
        var live=planState with {Outcomes=[due],Cooperation=summary with {Stage="active",Used=3,Result="due",ResultVersion=2}};
        var current=CurrentOutcome(live)!;
        Check(current.Caption.Contains("计划负责人 甲") && current.Caption.Contains("预算剩余 2 次") &&
            current.CanReview==Visibility.Visible && current.OpenLabel=="验收…" &&
            CurrentOutcome(live with {Pending=true})!.Caption.Contains("待处理") &&
            CurrentOutcome(live with {ReadOnly=true})!.CanReview==Visibility.Collapsed &&
            CurrentOutcome(live with {Mode="topic"})!.CanReview==Visibility.Collapsed &&
            CurrentOutcome(live with {Outcomes=[due with {Version=1}]})==null &&
            CurrentOutcome(live with {Outcomes=[due with {Archived=true}]})==null &&
            !current.SameVersion(due with {Plan="previous"}),"Only the matching live outcome may offer final review");
        var history=planState with {
            Posts=[new("user","测试",1000,"甲",null,false,1,null,"question",false,null,null,null)],
            Outcomes=[due with {Archived=true,After=1,State="passed"}]
        };
        Check(WithCommands(history)[0].Outcomes.Single().CanReview==Visibility.Visible &&
            WithCommands(history with {ReadOnly=true})[0].Outcomes.Single().CanReview==Visibility.Collapsed &&
            WithCommands(history with {Mode="topic"})[0].Outcomes.Single().CanReview==Visibility.Collapsed,
            "Do not show unusable archive buttons on a read-only desk or outside execution");
        ShowPlan(summary with {Stage="active",Used=5,Done=2,Reason="还有未交接的文件"});
        Check(planProgress.Text.Contains("协调已暂停") && (string)planProgress.ToolTip=="还有未交接的文件",
            "Completed reports with blocked handoff must not be presented as a final outcome");
        ShowPlan(summary with {Stage="active",Used=5,Done=2,Result="passed",Exhausted=true});
        Check((string)cooperation.Content=="协作计划" && planProgress.Text.Contains("待结束计划") &&
            planProgress.Text.Contains("预算剩余 0 次") && !QuickPreview.IsEnabled,"Passed plan must still be explicitly closed");
        ShowPlan(null);
        Check(QuickInput.Text=="@1 保留这份草稿" && !QuickInput.IsReadOnly && QuickPreview.IsEnabled &&
            QuickPlanLink.Visibility==Visibility.Collapsed && planProgress.Visibility==Visibility.Collapsed,
            "Closing a plan lost the draft or blocked a new order");
        QuickInput.Text=savedInput;
        SwitchChannel(Channel.Chat);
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
        // Registering a command is not proof of delivery. Exercise the same
        // reconciliation path as a core update, without touching a live hook.
        var target=new DirectiveTarget(b.Key,b.Label!,work.Id,3,"待递交",null);
        var card=new Directive("fresh",directive.Text,1,1,[target]);
        var sentCard=card with {Targets=[target with {Status="已交给钩子"}]};
        Check(DirectiveProblem(null).Length>0 && DirectiveProblem(card with {Targets=[]}).Length>0 &&
              DirectiveProblem(card).Length>0 &&
              DirectiveProblem(card with {Targets=[target with {Status="送达不明"}]}).Length>0 &&
              DirectiveProblem(card with {Targets=[sentCard.Targets[0],target with {Status="未触达"}]}).Length>0 &&
              DirectiveProblem(sentCard)=="" && DirectiveProblem(card with {Targets=[target with {Status="已响应"}]})=="",
              "Directive completion must account for each recipient");
        channelText.Text="@2 "+directive.Text;
        var receiptKey=(peer!,Channel.Directive);
        var review=new ChannelReview(peer!,Channel.Directive,directive,channelText.Text);
        void Register(Directive from) {
            directiveReceipts[receiptKey]=new(null,review.Input,null,DirectiveProblem(null));
            TrackDirective(review,[from],null);
            RefreshChannels(local with {Directives=[from]});
            Buttons();
        }
        Register(sentCard with {Targets=[sentCard.Targets[0] with {MessageId="other-job"}]});
        Check(channel==Channel.Directive && channelText.Text==review.Input && !channelPreview.IsEnabled &&
            directiveReceipts[receiptKey].Id==null,"Another task consumed a draft with identical text");
        Register(card);
        Check(channel==Channel.Directive && channelText.Text==review.Input && !channelPreview.IsEnabled &&
            recipients.Text.Contains("等待递交"),"Pending directive cleared the editor or allowed a duplicate");
        channelText.Text="@2 保留我的新指令";
        RefreshChannels(local with {Directives=[sentCard]});
        Check(channel==Channel.Directive && channelText.Text=="@2 保留我的新指令",
            "Earlier directive consumed a later draft");
        channelText.Text=review.Input;
        Register(card);
        RefreshChannels(local with {Directives=[sentCard]});
        Check(channel==Channel.Chat && channelText.Text==text && !directiveReceipts.ContainsKey(receiptKey),
            "Confirmed delivery did not restore the user's chat");
        SwitchChannel(Channel.Directive);
        Check(channelText.Text=="","A confirmed directive remained as a fresh draft");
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

public partial class CooperationWindow
{
    internal static void Smoke()
    {
        static void Check(bool ok,string message) { if(!ok) throw new IOException(message); }
        var json=new JsonSerializerOptions(JsonSerializerDefaults.Web);
        var doc=new Snapshot("stamp","none",null,0,false,false,null,null,
            [new("a","甲",0,false),new("b","乙",0,false)],[],[],[new(4,"补齐分工","乙")]);
        Spec? received=null;
        var ops=new List<string>();
        Task<JsonElement> Request(object command)
        {
            var value=JsonSerializer.SerializeToElement(command);
            string op=value.GetProperty("op").GetString()!;
            ops.Add(op);
            if(op=="round.coop.preview"){
                received=value.GetProperty("spec").Deserialize<Spec>(json)!;
                return Task.FromResult(JsonSerializer.SerializeToElement(new{token="ticket",detail="核对计划"}));
            }
            Check(op=="round.coop.approve" && value.GetProperty("token").GetString()=="ticket" &&
                  value.GetProperty("confirmed").GetBoolean(),"Plan preview was not confirmed");
            var active=doc with{Spec=received,Stage="active",Revision=1,Id="test",Info=new("active",0,8,"",0,0,2,null,false),
                Rows=[new(1,null,false,false,"可派发",true,null,null),new(2,null,false,false,"等任务 1",false,null,null)]};
            return Task.FromResult(JsonSerializer.SerializeToElement(active,json));
        }
        DecisionSource[] decisions=[new(9,new string('长',1200)),new(8,"@2 保持静默"){Sources=[2,4]}];
        var w=new CooperationWindow(Request,"desk","模拟计划",JsonSerializer.SerializeToElement(doc,json),decisions:decisions);
        static void Click(Button b)=>b.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        // Check the collapsed face, not just the model or the popup items.
        static void CheckCaption(ComboBox box,string expected)
        {
            box.ApplyTemplate();
            box.Measure(new Size(460,40));
            box.Arrange(new Rect(0,0,460,40));
            var grid=(Grid)System.Windows.Media.VisualTreeHelper.GetChild(box,0);
            var presenter=grid.Children.OfType<ContentPresenter>().Single();
            presenter.ApplyTemplate();
            var text=System.Windows.Media.VisualTreeHelper.GetChild(presenter,0) as TextBlock;
            Check(text?.Text==expected,"Unexpected collapsed choice in "+box.Name);
        }
        CheckCaption(w.Leader,"甲");
        w.Planner.SelectedIndex=1;
        CheckCaption(w.Planner,"乙");
        CheckCaption(w.Proposals,"#4 · 乙 · 补齐分工");
        Check(w.ChooseDecision.Visibility==Visibility.Visible && w.DecisionPanel.Visibility==Visibility.Collapsed &&
            w.Goal.Text.Length==0,"Opening a plan must not import a decision");
        Click(w.ChooseDecision);
        Check(w.DecisionPanel.Visibility==Visibility.Visible && w.DecisionPicker.SelectedIndex==0 &&
            !w.BringDecision.IsEnabled && w.DecisionHint.Text.Contains("1200"),"Long decision should require manual editing");
        Click(w.BringDecision);
        Check(w.Goal.Text.Length==0,"An overlong decision was truncated or imported");
        w.DecisionPicker.SelectedIndex=1;
        const string decisionGoal="落实决定 #8（来源 #2、#4）　@2 保持静默";
        w.Shell.Measure(new Size(700,470));
        w.Shell.Arrange(new Rect(0,0,700,470));
        w.Shell.UpdateLayout();
        Check(w.DecisionPreview.IsReadOnly && w.DecisionPreview.Text==decisionGoal && w.BringDecision.IsEnabled &&
            w.Goal.Text.Length==0,"Selecting a decision must preview its exact sources without applying it");
        w.Goal.Text="手写草稿";
        Check(!w.BringDecision.IsEnabled,"Import must be disabled over an existing goal");
        Click(w.BringDecision);
        Check(w.Goal.Text=="手写草稿","Decision import replaced a handwritten goal");
        w.Goal.Clear();
        Click(w.BringDecision);
        Check(w.Goal.Text==decisionGoal && w.DecisionPanel.Visibility==Visibility.Collapsed &&
            w.Leader.SelectedValue is "a" && w.Planner.SelectedValue is "b" && w.Steps.Items.Count==0 &&
            w.Result==null && ops.Count==0,"Import changed recipients or requested an action");
        w.Scope.Text="仅展示";
        Check(w.NextStep.Text.Contains("目标") && w.BoundaryText.Text=="仅展示" && w.BudgetText.Text.Contains("8 / 8"),
            "Missing current step, live scope or proposed budget");
        w.Total.Text="12";
        Check(w.BudgetText.Text.Contains("12 / 12"),"Edited budget was not reflected in the pinned summary");
        w.Total.Text="8";
        Click(w.AddButton);
        CheckCaption(w.Assignee,"甲");
        w.JobGoal.Text="草拟";w.Acceptance.Text="核对文字";w.Gate.IsChecked=true;
        Click(w.AddButton);
        CheckCaption(w.Assignee,"乙");
        w.JobGoal.Text="复核";w.Acceptance.Text="检查";w.Review.IsChecked=true;
        Check(w.StepOptions.IsExpanded && w.AccessLine.Text.Contains("圆桌审批开启") &&
            w.StepTitle.Text.Contains("乙"),"Missing active step permissions or assignee");
        ((CheckBox)w.Dependencies.Children[0]).IsChecked=true;
        Click(w.Preview);
        Check(w.ReviewPage.Visibility==Visibility.Visible && received?.Goal==decisionGoal && received.Steps.Count==2 && received.Steps[0].Gate &&
              received.Steps[0].Goal=="草拟" && received.Steps[1].After.SequenceEqual([1]) &&
              received.Steps[1].To=="b" && received.Steps[1].Review,"Plan editor lost a gate, recipient or dependency");
        Click(w.ConfirmPlan);
        Check(!w.Editing && w.Result==null && ops.Count==2 && w.Note.Text.Contains("已批准"),"Plan approval must not send");
        Check(w.ChooseDecision.Visibility==Visibility.Collapsed,"Approved plan still offers to import decisions");
        w.SelectStep(2);
        Check(w.Dispatch.Visibility==Visibility.Collapsed && !w.StepFields.IsEnabled,"Blocked work was actionable");
        w.SelectStep(1);
        Check(w.Dispatch.Visibility==Visibility.Visible,"Ready task not selectable");
        Click(w.Dispatch);
        Check(w.Result?.Subject=="任务 1 · 任务执行人 甲" && JsonSerializer.SerializeToElement(w.Result.Work).GetProperty("stepNo").GetInt32()==1 &&
              ops.Count==2,"Selecting a task must return to review only");
        var active=doc with{Stage="active",Spec=received,Info=new("active",0,8,"",0,0,2,null,false),
            Rows=[new(1,null,false,false,"可派发",true,null,null),new(2,null,false,false,"等任务 1",false,null,null)]};
        int starts=0;
        Task<JsonElement> Schedule(object request) {
            var args=JsonSerializer.SerializeToElement(request);
            if(args.GetProperty("op").GetString()=="round.coop.runPreview")
                return Task.FromResult(JsonSerializer.SerializeToElement(new{token="run",detail="核对范围"}));
            Check(args.GetProperty("op").GetString()=="round.coop.start" && args.GetProperty("confirmed").GetBoolean() &&
                  args.GetProperty("token").GetString()=="run","Wrong scope for automatic execution");
            starts++;
            return Task.FromResult(JsonSerializer.SerializeToElement(active with {Info=active.Info! with {Live=true}},json));
        }
        var start=new CooperationWindow(Schedule,"desk","模拟计划",JsonSerializer.SerializeToElement(active,json));
        var gate=active with {Info=active.Info! with {Waiting=1},Rows=[
            active.Rows[0] with {Input=27,Gate=true,Report="仅展示",Ready=false},active.Rows[1]]};
        var gating=new CooperationWindow(Schedule,"desk","模拟计划",JsonSerializer.SerializeToElement(gate,json));
        gating.ShowPendingReview();
        Check(gating.selected==1 && gating.Accept.Visibility==Visibility.Visible && gating.Report.Text=="仅展示" &&
              gating.NextStep.Text.Contains("等你验收") && !gating.StepOptions.IsExpanded && starts==0,
              "Opening a pending gate must only focus the requested report");
        gating.Close();
        Click(start.RunPreview);
        Check(starts==0 && start.ConfirmPlan.Content.ToString()=="确认并开始协调","Unconfirmed start");
        Click(start.ConfirmPlan);
        Check(starts==1 && start.Result==null && start.returnToDesk,"Automatic start should return to the board");
        var longGoal="复核"+new string('长',1198);
        var outcome=new Outcome("v2","test","夜航","甲",2,"due",1000,
            [new(2,"乙",longGoal,6,2,"R-002","提醒","已测","无",["file.txt"],["abcd"],[],null,["甲"])]);
        var closed=active with{Id="test",Outcome=outcome,Info=active.Info! with{Used=5,Done=2,Result="due",ResultVersion=2}};
        var result=new CooperationWindow(Schedule,"desk","模拟计划",JsonSerializer.SerializeToElement(closed,json));
        result.ShowCurrentOutcome(outcome with {Stamp="old"});
        Check(result.OutcomePage.Visibility==Visibility.Collapsed,"An old version opened a different outcome");
        result.ShowCurrentOutcome(outcome with {Version=1});
        Check(result.OutcomePage.Visibility==Visibility.Collapsed,"An old card opened a newer version with the same stamp");
        result.ShowCurrentOutcome(outcome);
        Check(result.OutcomeTitle.Text.Contains("计划负责人 甲") && result.OutcomeTitle.Text.Contains("预算剩余 3 次") &&
            result.OutcomeTitle.Text.Contains("由你最终验收") && result.OutcomeChoices.Visibility==Visibility.Visible,
            "The current outcome must show its owner, remaining budget and final review action");
        Check(result.OutcomePage.Visibility==Visibility.Visible && result.OutcomeDetail.Text.Contains("abcd") &&
            result.OutcomeDetail.Text.Contains("file.txt") && result.OutcomeDetail.Text.Contains("已测") &&
            result.RepairItem.Items.Count==1 && result.RepairItem.SelectedIndex==-1 && starts==1,"Incomplete outcome or implicit decision");
        var picker=result.RepairItem;
        picker.SelectedIndex=0;
        CheckCaption(picker,"任务 2 · 乙 · "+longGoal);
        // The popup measures its items independently of the closed selector.
        var option=new ComboBoxItem {Content=picker.SelectedItem,ContentTemplate=picker.ItemTemplate};
        option.Measure(new Size(double.PositiveInfinity,double.PositiveInfinity));
        Check(picker.ActualWidth is >0 and <=320 && option.DesiredSize.Width is >100 &&
            option.DesiredSize.Width+2<=picker.ActualWidth && result.OutcomeDetail.Text.Contains(longGoal) &&
            picker.SelectedItem is Part {No:2},"Long repair goal widened the menu or changed the task");
        Check(result.CompareItem.SelectedItem is CommitChoice {Id:null} && result.CompareItem.Items.Count==2,
            "Default comparison should be cumulative and preserve a single commit");
        var passed=outcome with {State="passed"};
        result.Reload(JsonSerializer.SerializeToElement(closed with{Outcome=passed,Info=closed.Info! with{Result="passed"}},json));
        result.ShowPendingReview();
        Check(result.OutcomeTitle.Text.Contains("已验收，待结束计划") && result.OutcomeTitle.Text.Contains("「结束计划」") &&
            result.NextStep.Text.Contains("结束计划") && result.BudgetText.Text.Contains("3 / 8") &&
            result.OutcomeTitle.Text.Contains("预算剩余 3 次") && result.End.Visibility==Visibility.Visible &&
            result.End.IsEnabled && result.OutcomeChoices.Visibility==Visibility.Collapsed && starts==1,
            "Passing an outcome must expose the separate end-plan step without repeating review or dispatch");
        result.Close();
        var saved=passed with {Parts=[outcome.Parts[0] with {
            Revisions=[new(3,1,["1234"]),new(6,2,["abcd"])]}]};
        var unchanged=saved.Parts[0] with {Commits=[],Revisions=[new(3,1,["1234"])]};
        Check(CommitChoice.For(unchanged).Single() is {Id:"1234",Input:3} &&
            unchanged.Detail.Contains("仅可逐笔"),"A stale diff must not claim to include the final version");
        var requests=new List<JsonElement>();
        Task<JsonElement> ReadDiff(object command) {
            var c=JsonSerializer.SerializeToElement(command);
            requests.Add(c);
            return Task.FromResult(JsonSerializer.SerializeToElement(new{diff="patch "+requests.Count}));
        }
        var archive=new CooperationWindow(ReadDiff,"desk","归档",JsonSerializer.SerializeToElement(new{stamp="s",outcome=saved},json),archive:true);
        Check(archive.OutcomeTitle.Text.Contains("已验收") && archive.OutcomeTitle.Text.Contains("已归档") &&
            !archive.OutcomeTitle.Text.Contains("结束计划") && !archive.OutcomeTitle.Text.Contains("预算剩余") &&
            archive.ChooseDecision.Visibility==Visibility.Collapsed,
            "An archived outcome must not inherit a live budget or offer plan actions");
        Check(archive.OutcomePage.Visibility==Visibility.Visible && archive.OutcomeChoices.Visibility==Visibility.Collapsed &&
            archive.PlanActions.Visibility==Visibility.Collapsed && archive.TaskSidebar.Visibility==Visibility.Collapsed &&
            archive.RefreshButton.Visibility==Visibility.Collapsed && archive.CompareItem.Items.Count==3 &&
            archive.OutcomeDetail.Text.Contains("1234") && requests.Count==0,"Archive must be read-only and load patches on demand");
        Click(archive.CompareButton);
        Check(requests.Count==1 && requests[0].GetProperty("op").GetString()=="round.coop.diff" &&
            requests[0].GetProperty("archive").GetString()=="test" && requests[0].GetProperty("cumulative").GetBoolean() &&
            archive.Diff.Text=="patch 1","Archive did not request the bound cumulative diff");
        archive.CompareItem.SelectedIndex=1;
        Check(archive.Diff.Text=="" && archive.Diff.Visibility==Visibility.Collapsed,"Stale diff remained visible");
        Click(archive.CompareButton);
        Check(requests.Count==2 && requests[1].GetProperty("input").GetInt32()==3 &&
            requests[1].GetProperty("commit").GetString()=="1234" && archive.Diff.Text=="patch 2",
            "Earlier commit selection lost its original input");
        archive.Close();
    }
}
