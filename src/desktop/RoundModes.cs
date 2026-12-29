using System.Text;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;

namespace YuanTable;

public partial class RoundView
{
    private string mode="topic";
    private bool workPreview,taskPreview,nativeReviewPreview,cooperationTask;
    // Execution has no order of its own. Remember whether the previous
    // discussion used its default before hiding it behind the workbench.
    private readonly Dictionary<string,bool> defaultBeforeExecution=new();

    private void ModeButtons(bool canEdit,bool naming)
    {
        bool present=peer!=null && !naming;
        ModeBar.Visibility=present?Visibility.Visible:Visibility.Collapsed;
        bool available=canEdit && present && Body.IsEnabled;
        var canSwitch=available && !pending && !readOnly && !dispatchPaused;
        foreach(var button in new[]{ChatMode,TopicMode,ExecuteMode}) {
            bool selected=(string)button.Tag==mode;
            button.Style=(Style)FindResource(selected?"ActiveTab":"ModeTab");
            button.IsEnabled=canSwitch;
        }
        var workAvailable=available || Parallel && present && Body.IsEnabled && !busy && client!=null;
        Board.IsEnabled=Requests.IsEnabled=DiscussionRequests.IsEnabled=workAvailable;
        HelpInbox.IsEnabled=canSwitch;
        bool execute=present && mode=="execute";
        ExecutionTools.Visibility=Shown(execute);
        if(!Parallel && present) OrderTitle.Text=(execute?"执行席位":"本桌成员")+"　"+chosen.Count+" 席";
        Batches.IsEnabled=execute && canSwitch && !Parallel;
        bool compose=execute && (Parallel || !Active && !pending);
        ExecuteBar.Visibility=Shown(compose && channel==Channel.Task);
        ExecuteBar.IsEnabled=workAvailable;
        SendBar.Visibility=Shown(!compose);
        Draft.Visibility=execute?Visibility.Collapsed:Visibility.Visible;
        if(execute) {
            Sub.Text=dispatchPaused?"派发已暂停，仍可下达指令或核对回执":
                planSummary!=null?"进度看「协作计划」，调整用「指令」":"单次用「派任务」，分步用「协作计划」";
            EmptyHeading.Text="执行中也能聊天";
            EmptyNote.Text="聊天不改变任务。要交付文件、返修或跨仓回传，打开「协作请求」。";
        } else if(present) {
            EmptyHeading.Text=mode=="chat"?"从一句话开始":"这张桌还没有议题";
            EmptyNote.Text=mode=="chat"?"想深入讨论时，引用发言再切到「议题」":
                Automatic?"写下问题即可，圆桌会从参与者中选择开场和接话成员":
                PauseEach.IsChecked==true?"先听一席的意见，再决定谁来接话":"按顺序发言，想只问一位就点「点名」";
        }
    }

    private async void ModeClicked(object sender,RoutedEventArgs e)=>await Run(async()=>{
        await ChangeModeAsync((string)((Button)sender).Tag);
        FocusComposer();
    });
    private async Task ChangeModeAsync(string nextMode)
    {
        if(mode==nextMode) return;
        if(nextMode=="execute") { settingsOpen=true; bulletinOpen=false; }
        bool standard=mode=="execute" && defaultBeforeExecution.TryGetValue(peer!,out var saved)
            ?saved:UsesDefaultOrder();
        var state=await Request(new {op="round.mode",peer,mode=nextMode});
        toolsOpen=false;
        if(arranging) { arranging=false; ShowOrder(); }
        if(nextMode=="execute") defaultBeforeExecution[peer!]=standard;
        else defaultBeforeExecution.Remove(peer!);
        QuickDrawer.Visibility=Visibility.Collapsed;
        QuickReview.IsChecked=false;
        token=skip=null;
        Render(state,true);
        if(mode!="execute") {
            if(CurrentChat || mode=="topic" && budget?.Chat==true) {
                ConfigureAgenda(CurrentChat,true);
                return;
            }
            if(mode=="chat" && Continue.IsChecked!=true && History.SelectedIndex==0)
                RestoreHistory(false);
            if(standard) DefaultOrder();
            else SequenceChanged(Sequence,null!);
        }
        Buttons();
    }
    private void WorkClicked(object sender,RoutedEventArgs e)
    {
        toolsOpen=false;
        OpenWork((string)((Button)sender).Tag);
    }

    private async void BatchesClicked(object sender,RoutedEventArgs e)
    {
        if(!Batches.IsEnabled || peer==null || mode!="execute" || Active || Parallel || pending || readOnly) return;
        var desk=peer;
        var connection=client;
        await Run(()=>{
            var dialog=new BatchWindow(desk,deskTitle,QuickRepo.Text,command=>
                connection!=null && client==connection && peer==desk
                    ?connection.SendAsync(command)
                    :throw new InvalidOperationException("圆桌连接已变，请重新打开 Git 批次。")) {
                Owner=Window.GetWindow(this)
            };
            dialog.ShowDialog();
            if(dialog.Result!=null) Status.Text=dialog.Result;
            return Task.CompletedTask;
        });
    }

    internal static object WorkPreviewCommand(string? peer,object work,string? editMode,string? targetRepo,bool nativeReview=false,
        MeetingScope? meeting=null,bool useSaved=false)
    {
        var command=new Dictionary<string,object?> {["op"]="round.preview",["peer"]=peer,["work"]=work};
        if(editMode!=null) {
            command["editMode"]=editMode;
            if(targetRepo!=null) command["targetRepo"]=targetRepo;
        }
        if(nativeReview) command["nativeReview"]=true;
        if(useSaved && meeting==null) command["useSaved"]=true;
        if(meeting!=null) command["meeting"]=new {seats=meeting.Seats,limit=meeting.Limit,wake=meeting.Wake};
        return command;
    }

    internal static string RepoPreview(JsonElement data,JsonElement target,Session seat,string? policy,string? requested)
    {
        var repo=data.TryGetProperty("targetRepo",out var value)?value.GetString():null;
        if(policy==null && repo==null && requested==null) return "";
        var cwd=target.TryGetProperty("cwd",out var source)?source.GetString():null;
        if(policy==null || string.IsNullOrEmpty(repo) || !RoundWorkPanel.LocalPath(repo) ||
            string.IsNullOrEmpty(cwd) || !string.Equals(cwd,seat.Cwd,StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("未核实原会话目录和目标仓库，请核对程序版本和路径后重新预览。");
        var input=requested!=null && requested!=repo?$"所选路径　{requested}\n":"";
        return $"原会话目录　{cwd}\n{input}目标仓库　{repo}\n"+
            "请核对实际仓库。圆桌按目标仓库管理编辑权和提交，原会话权限不变。\n"+
            "工作公示　同桌同仓库的协作席可查看自报进度、占用文件、提交和依赖。任务正文和私有答复不公示。";
    }

    private async Task PreviewWork(object work,string? editMode=null,string? targetRepo=null,bool nativeReview=false,
        bool proposedBySeat=false,MeetingScope? meeting=null,bool useSaved=true)
    {
        if(dispatchPaused) throw new InvalidOperationException("本桌派发已暂停，请恢复后再预览。");
        object command=WorkPreviewCommand(peer,work,editMode,targetRepo,nativeReview,meeting,useSaved);
        var data=await client!.SendAsync(command);
        var target=data.GetProperty("targets").EnumerateArray().Single();
        var key=target.GetProperty("key").GetString();
        var seat=chosen.Single(s=>s.Key==key);
        var kind=data.GetProperty("workKind").GetString();
        var request=JsonSerializer.SerializeToElement(work);
        bool followup=request.TryGetProperty("prior",out var prior);
        if(data.GetProperty("title").GetString()!=deskTitle || data.GetProperty("calls").GetInt32()!=1 ||
           request.GetProperty("kind").GetString()!=kind ||
           request.TryGetProperty("to",out var to) && to.GetString()!=seat.Key ||
           data.GetProperty("order").EnumerateArray().Single().GetString()!=key)
            throw new InvalidOperationException("定向目标已变，请重新预览。");
        var label=kind switch {
            "task"=>request.TryGetProperty("wakeId",out _)?"唤醒任务":"执行任务",
            "dispatch"=>"派发请求","return"=>"回传交付","help"=>"一次咨询",
            "plan"=>followup?"复核分工":"协商分工",
            _=>throw new InvalidOperationException("无法识别本次操作。")
        };
        var route=target.GetProperty("route").GetString();
        if((data.TryGetProperty("nativeReview",out var enabled) && enabled.GetBoolean())!=nativeReview ||
            nativeReview && (kind is not ("task" or "dispatch") || route=="exec" ||
            !target.TryGetProperty("hookNote",out var info) || string.IsNullOrWhiteSpace(info.GetString())))
            throw new InvalidOperationException("圆桌审批与本次派发不符，请核对程序版本、钩子和执行方式。");
        var policy=data.TryGetProperty("editMode",out var value)?value.GetString():null;
        if(policy!=editMode || policy!=null && (kind is not ("task" or "dispatch") || route=="exec"))
            throw new InvalidOperationException("协作编辑策略与本次派发不符，请核对引擎与执行方式，重新预览。");
        var repository=RepoPreview(data,target,seat,policy,targetRepo);
        var permission=route switch {
            "queue" when seat.Harness=="codex"=>"Codex 原进程排队，沿用原权限。材料经本机命令行传递，排队后无法撤回。",
            "exec" when seat.Harness=="codex"=>"Codex 独立进程只读接续，不能写入文件。需要写入时请返回，改选具备权限的原窗口。",
            "sidecar" when seat.Harness=="agy"=>"Antigravity App 以用户输入接收，沿用原窗口权限，送达后无法撤回。",
            _=>throw new InvalidOperationException("未识别的投递方式。")
        };
        var details=new StringBuilder();
        var canMeet=kind=="task" && !request.TryGetProperty("wakeId",out _) && route!="exec" &&
            data.TryGetProperty("canMeet",out var capable) && capable.GetBoolean();
        var hasMeeting=data.TryGetProperty("meeting",out var grant);
        bool saved=data.TryGetProperty("savedMeeting",out var applied) && applied.GetBoolean();
        if(saved) {
            if(!useSaved || meeting!=null || !hasMeeting || grant.GetProperty("wake").GetBoolean())
                throw new InvalidOperationException("本桌短会范围已变，请重新预览。");
            meeting=new MeetingScope(grant.GetProperty("targets").EnumerateArray().Select(x=>x.GetProperty("key").GetString()!).ToArray(),
                grant.GetProperty("limit").GetInt32(),false);
        }
        if(hasMeeting!=(meeting!=null) || meeting!=null && !canMeet)
            throw new InvalidOperationException("短会范围无法核对，请重新预览。");
        bool meetingQueue=false;
        if(meeting!=null) {
            var result=DescribeMeeting(grant,chosen,seat.Key,meeting,false);
            meetingQueue=result.Queue;
            details.AppendLine($"「{deskTitle}」　任务给 {seat.Label} 1 次 ＋ 短会最多 {result.Calls} 次，合计最多 {result.Calls+1} 次。");
            if(seat.Harness=="codex")
                details.AppendLine(data.TryGetProperty("hookTrustNote",out var trust) && trust.GetString() is {Length:>0} trustNote
                    ?trustNote:"注意 · 核心未返回 Codex 钩子信任状态，请先核对程序版本及 /hooks。");
            details.AppendLine().AppendLine(saved?"【沿用本桌短会设置，可仅本次关闭】":"【本次短会授权】").AppendLine(result.Text);
        } else details.AppendLine($"「{deskTitle}」　仅发给 {seat.Label}　·　1 次调用").AppendLine();
        if(data.TryGetProperty("skippedMeeting",out var skipped)) details.AppendLine(skipped.GetString());
        if(data.TryGetProperty("cooperationNote",out var planNote)) details.AppendLine(planNote.GetString());
        else if(request.TryGetProperty("projectId",out _)) throw new InvalidOperationException("无法核对协作预算，请重新打开计划。");
        details.AppendLine("【接收会话与工作区】");
        if(policy==null) details.AppendLine(seat.Detail.TrimEnd());
        else details.AppendLine($"{seat.Engine}　{seat.Title}").AppendLine(seat.Id).AppendLine(repository)
            .AppendLine($"协作编辑　{(policy=="strict"?"严格":"常规")}　·　仅本次任务，私聊不受管。");
        details.AppendLine().AppendLine("【权限与调用】").AppendLine(permission);
        if(target.TryGetProperty("waitHint",out var waitingHint) && waitingHint.GetString() is {Length:>0} hint)
            details.AppendLine(hint);
        if(proposedBySeat)
            details.AppendLine("本任务来自成员提出的分工建议。请逐项核对下方范围，确认后才会授权并发送。");
        if(request.TryGetProperty("wakeId",out var wake))
            details.AppendLine($"只接续一次依赖 {wake.GetString()}。请核对仓库和操作范围。原任务的编辑权和审批不会继承。");
        if(nativeReview) details.AppendLine("在圆桌审批　·　仅本次任务，每条操作需单独确认。");
        if(target.TryGetProperty("hookNote",out var hook) && hook.GetString() is {Length:>0} note)
            details.AppendLine("执行提醒　"+note);
        if(target.TryGetProperty("model",out var m))
            details.AppendLine("上轮模型　"+m.GetString()+"　"+(target.TryGetProperty("effort",out var effort)?effort.GetString():""));
        if(data.GetProperty("continuing").GetBoolean()) {
            var current=data.GetProperty("budget").Deserialize<Budget>(options)!;
            details.AppendLine($"占用暂停中讨论的 1 次额度，当前已用 {current.Used}/{current.Limit}。{RoundEnd(current)}，本次最多等待十分钟。");
        }
        if(kind is "task" or "dispatch")
            details.AppendLine("请确认工作区、操作范围和验收条件。原窗口已有权限不会因文字限制而降低。");
        if(kind=="plan") details.AppendLine(followup
            ?$"这次会把第 #{prior.GetInt32()} 份分工的完整方案交给该席复核。仅文字，执行仍需逐席确认。"
            :"仅请本席提出文字分工。其他成员本次不会收到指令，复核或执行时需要再次确认。");
        details.AppendLine().AppendLine("【将发送的内容】")
            .AppendLine("仅附下列材料。定向记录保存在本桌，不自动转发，原会话仍记得这次交流。")
            .AppendLine().AppendLine(target.GetProperty("instruction").GetString()).AppendLine()
            .Append(target.GetProperty("materials").EnumerateArray().Single().GetProperty("正文").GetString());
        workPreview=true;
        nativeReviewPreview=nativeReview;
        taskPreview=kind=="task";
        cooperationTask=request.TryGetProperty("projectId",out _);
        acceptQueue=route=="queue" || meetingQueue;
        token=data.GetProperty("token").GetString();
        skip=null;
        ReviewTitle.Text="核对"+label+"　·　"+seat.Label+(meeting==null?"":"　＋　短会授权");
        Details.Text=details.ToString();
        ShowReview((acceptQueue?"同意原权限排队并":"确认")+(meeting==null?label:"派发含短会的任务"),true);
        if(canMeet) OfferMeeting(seat,meeting,scope=>PreviewWork(work,editMode,targetRepo,nativeReview,proposedBySeat,scope,false));
        if(meeting!=null) meetingToken=token;
    }
}
