using System.Diagnostics;
using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace YuanTable;

// Build a second, isolated desk using the ordinary round commands and a fake
// wire. The WPF half only previews operations. It never confirms an invocation.
internal static class WorkPanelSmoke
{
    private static async Task SeedAsync(string dir,bool parallel,bool extension)
    {
        var start=new ProcessStartInfo("node.exe") {
            UseShellExecute=false,CreateNoWindow=true,RedirectStandardError=true,WorkingDirectory=AppContext.BaseDirectory
        };
        start.ArgumentList.Add("--input-type=module");
        start.ArgumentList.Add("-e");
        start.ArgumentList.Add("""
            import assert from 'node:assert/strict';
            import {homedir} from 'node:os';
            import {dirname,join} from 'node:path';
            import {mkdirSync} from 'node:fs';
            import {setImmediate as tick} from 'node:timers/promises';
            import {Journal} from './core/journal.mjs';
            import {codexIndex} from './core/codex-session.mjs';
            import {Rounds} from './core/rounds.mjs';
            const dir=process.argv[1], home=dirname(dir);
            assert.equal(homedir(),home);
            assert.equal(process.env.CODEX_HOME,join(home,'codex'));
            const items=codexIndex(process.env.CODEX_HOME,'fixture');
            assert.equal(items.length,2);
            assert(items.every(s=>s.cwd===join(home,'工程甲') && !s.problem));
            const wire={connected:true,list:()=>({items,errors:[]}),pin:()=>({}),
              blocked:()=>false,close(){},
              async send(p,signal,progress,deliver){
                deliver(p.work?.kind==='plan'?'需保留原表单。\n【分工】2 | 提议目标 | 建议范围 | 验收':p.work?'**私有回报** 🎉':'公开建议 😂');
              }};
            mkdirSync(dir);
            const log=new Journal(dir);
            const rounds=new Rounds(log.db,dir,()=>{},wire);
            let peer;
            const cmd=(op,more={})=>rounds.command({op:'round.'+op,peer,...more});
            const seats=cmd('list').items.map(s=>s.key);
            peer=cmd('create',{seats,title:'协作测试'}).peer;
            for(const input of [
              {text:'请提案',order:[seats[0]]},
              {work:{kind:'task',to:seats[1],goal:'整理回报',scope:'**仅本桌**',acceptance:'合成结果'}},
              {work:{kind:'plan',to:seats[1],seats:[seats[1],seats[0]],goal:'分配工作',sources:[2]}}
            ]) {
              if(input.work) cmd('mode',{mode:'execute'});
              const {token}=cmd('preview',input);
              cmd('send',{token,acceptWork:!!input.work});
              await tick();
              assert(!cmd('status').pending && !cmd('status').active);
            }
            cmd('mode',{mode:'topic'});
            assert.equal(cmd('work').reports[0].reply,'**私有回报** 🎉');
            if(process.argv[2]==='extension') {
              const answers=['### 执行顺序\n- 先校验 **来源**\n- 再核对交接',
                '可以补一条。\n> 保留原始回执。\n\n**涉及范围** 仅本次任务 👍'];
              wire.send=async(p,signal,progress,deliver)=>deliver(answers.shift());
              const {token}=cmd('preview',{text:'如何验收？',strategy:'auto',limit:2,perSeat:1,
                roundMinutes:0,history:'current'});
              cmd('send',{token,acceptAuto:true});
              await tick();
              assert(cmd('status').budget.again && !cmd('status').active,cmd('status').phase);
            }
            if(process.argv[2]==='parallel') {
              cmd('mode',{mode:'execute'});
              const stops=[];
              wire.send=()=>new Promise((resolve,reject)=>stops.push(()=>reject(Error('模拟中断'))));
              for(const [i,to] of seats.entries()) {
                const work={kind:'task',to,goal:'并行任务 '+(i+1),scope:'只读',acceptance:'报告'};
                const {token}=cmd('preview',{work});
                cmd('send',{token,acceptWork:true});
              }
              assert.equal(cmd('status').executions.filter(x=>x.active).length,2);
              for(const stop of stops) stop();
              await tick();
              assert.equal(cmd('status').executions.filter(x=>!x.active).length,2);
            }
            rounds.close();
            log.db.close();
            """);
        start.ArgumentList.Add(dir);
        start.ArgumentList.Add(extension?"extension":parallel?"parallel":"single");
        using var seed=Process.Start(start)!;
        var diagnostics=seed.StandardError.ReadToEndAsync();
        await seed.WaitForExitAsync();
        if(seed.ExitCode!=0) throw new IOException("Unable to prepare isolated work panel. "+await diagnostics);
    }

    internal static async Task RunAsync(string home, Action<Button> click, Func<Func<bool>,Task> wait,
        Func<DependencyObject,IEnumerable<Button>> buttons,bool preview)
    {
        CheckEditing(click);
        CheckMeeting();
        CheckApprovals(click);
        await CheckBatchesAsync(click,wait);
        await CheckDeskAsync(home,click,wait,buttons,false,preview,true);
        await CheckDeskAsync(home,click,wait,buttons,false,preview);
        await CheckDeskAsync(home,click,wait,buttons,true,preview);
    }

    // No native hooks, tools or messages. Exercise the commands the panel
    // emits, including a status change between review and confirmation.
    private static void CheckEditing(Action<Button> click)
    {
        var p=new RoundWorkPanel();
        var member=new RoundView.Session("a","fixture","codex","示例工程",@"X:\docs",null,0,"席位甲","Codex");
        var second=member with {Key="b",Label="席位乙",Cwd=@"X:\other"};
        var recipient=RoundView.Address("＠02，@席位甲：整理焦点 @席位乙", [member,second]);
        if(!recipient.Keys.SequenceEqual(["b","a"]) || recipient.Goal!="整理焦点 @席位乙" ||
            RoundView.Address("@席位甲 @01 重复",[member,second]).Error.Length==0 ||
            RoundView.Address("@不存在 不发送",[member,second]).Error.Length==0 ||
            RoundView.Address("@Codex 2 查缺口",[member with {Label="Codex 2"},second]).Keys.Single()!="a")
            throw new IOException("Ambiguous or incorrectly assigned execution mention");
        var request=new RoundWorkPanel.Ticket("R-010","user","a","交付","范围","验收","open",0,1,null,null,null,[]);
        var snapshot=new RoundWorkPanel.Snapshot("execute",[],[request],[]);
        var waiting=new RoundWorkPanel.EditRecord("check-a","席位甲",["a.cs","b.cs"],"strict","待核对",true,[],@"X:\repo",2);
        var released=waiting with {Phase="已释放",CanCheck=false,Commits=[new string('c',40)]};
        var previews=new List<(string? Kind,string? Mode,string? Repo)>();
        var reviews=new List<bool>();
        var saves=new List<JsonElement>();
        var callbacks=new RoundWorkPanel.Callbacks(()=>{},_=>{},(work,mode,repo,review)=>{
            previews.Add((JsonSerializer.SerializeToElement(work).GetProperty("kind").GetString(),mode,repo));
            reviews.Add(review);
        },
            (cmd,_)=>saves.Add(JsonSerializer.SerializeToElement(cmd)),()=>{});
        void Check(bool ok,string step)
        {
            if(!ok) throw new IOException("Edit panel "+step+" "+p.Notice.Text);
        }
        const string notice="有命令未启动。反重力准备沙箱时被拒绝访问。";
        var report=new RoundWorkPanel.Report(5,"a","测试","只读","核对","**原文**",false,null,CommandNotice:notice);
        p.ShowTable("probe","模拟","task",snapshot with {Reports=[report]},[member,second],[],false,callbacks,[],[]);
        Check(p.Heading.Text.Contains("命令提示") && p.Rows.Items.Count==5,"separate native command notice");
        p.ShowTable("desk","协作","task",snapshot,[member,second],[],false,callbacks,[],[waiting]);
        p.Measure(new Size(860,560));
        p.Arrange(new Rect(0,0,860,560));
        p.UpdateLayout();
        Check(p.EditSection.Visibility==Visibility.Visible && p.EditPolicy.SelectedIndex==0 && p.RepoSection.Visibility==Visibility.Collapsed &&
            p.EditPolicy.ActualWidth>=250 && p.EditTab.ActualWidth>=50,"default single writer and policy layout");
        p.Goal.Text="任务";
        p.Scope.Text="范围";
        p.Acceptance.Text="验收";
        click(p.Submit);
        p.EditPolicy.SelectedIndex=2;
        p.Measure(new Size(860,560));
        p.Arrange(new Rect(0,0,860,560));
        p.UpdateLayout();
        Check(p.RepoSection.Visibility==Visibility.Visible && p.TargetRepo.ActualWidth>=230 &&
            p.BrowseRepo.ActualWidth>=40 && p.EditHint.Text.Contains("权限不变"),"target repository field layout");
        click(p.Submit);
        foreach(var invalid in new[]{@"..\repo",@"X:repo",@"\\host\share",@"\root"}) {
            p.TargetRepo.Text=invalid;
            click(p.Submit);
            Check(p.Notice.Text.Contains("完整路径") && previews.Count==2,"invalid absolute repository");
        }
        const string taskRepo=@"X:\代码 仓库";
        const string requestRepo=@"X:\dispatch";
        p.TargetRepo.Text=taskRepo;
        p.NativeReview.IsChecked=true;
        click(p.Submit);
        p.RequestTab.IsChecked=true;
        Check(p.EditPolicy.SelectedIndex==0 && p.EditSection.Visibility==Visibility.Visible &&
            p.TargetRepo.Text=="" && p.NativeReview.IsChecked==false,"dispatch policy starts clear");
        p.EditPolicy.SelectedIndex=1;
        Check(p.RepoOrigin.Text.Contains(member.Cwd!),"show dispatch session cwd");
        p.TargetRepo.Text=requestRepo;
        p.NativeReview.IsChecked=true;
        click(p.Submit);
        Check(reviews.SequenceEqual([false,false,true,true]),"approval is per task and per dispatch");
        Check(previews.Count==4 && previews[0]==("task",null,null) && previews[1]==("task","strict",null) &&
            previews[2]==("task","strict",taskRepo) && previews[3]==("dispatch","normal",requestRepo),
            "dispatch and task scope");
        p.EditTab.IsChecked=true;
        Check(p.EditSection.Visibility==Visibility.Collapsed && p.NewItem.Visibility==Visibility.Collapsed &&
            p.Rows.Items.Count==4 && p.Submit.IsEnabled,"pending edit list");
        click(p.Submit);
        Check(p.ConfirmBody.Text.Contains("check-a") && p.ConfirmBody.Text.Contains("b.cs") &&
            p.ConfirmBody.Text.Contains(@"X:\repo") && p.ConfirmBody.Text.Contains("#2") && saves.Count==0,
            "preview exact group");
        p.RefreshEdits([waiting with {GitFiles=["a.cs"]}]);
        Check(p.Confirmation.Visibility==Visibility.Collapsed && p.Rows.Items.Count==5 && saves.Count==0,
            "Git grant change expires confirmation");
        click(p.Submit);
        Check(p.ConfirmBody.Text.Contains("当前 Git 提交权\na.cs\n\n"),
            "only show explicitly granted Git paths");
        p.RefreshEdits([released]);
        Check(p.Confirmation.Visibility==Visibility.Collapsed && p.Submit.Visibility==Visibility.Collapsed &&
            p.Rows.Items.Count==5 && saves.Count==0,"expired confirmation and commit record");
        p.RefreshEdits([waiting]);
        click(p.Submit);
        click(p.ConfirmLocal);
        var saved=saves.Single();
        Check(saved.GetProperty("op").GetString()=="round.editCheck" && saved.GetProperty("peer").GetString()=="desk" &&
            saved.GetProperty("editId").GetString()=="check-a" && saved.GetProperty("confirmed").GetBoolean(),
            "confirmed edit check targets one claim");
        p.TaskTab.IsChecked=true;
        Check(p.EditPolicy.SelectedIndex==2 && p.Goal.Text=="任务" && p.TargetRepo.Text==taskRepo,"restore edited draft");
        Check(p.NativeReview.IsChecked==false,"approval not restored from draft");
        p.NativeReview.IsChecked=true;
        p.ToSeat.SelectedIndex=1;
        Check(p.TargetRepo.Text=="" && p.NativeReview.IsChecked==false && p.SeatReset.Visibility==Visibility.Visible,
            "no approval or repo carry-over on recipient change");
        p.RequestTab.IsChecked=true;
        Check(p.EditPolicy.SelectedIndex==1 && p.TargetRepo.Text==requestRepo,"dispatch draft restored");
        p.EditPolicy.SelectedIndex=0;
        Check(p.TargetRepo.Text=="" && p.RepoSection.Visibility==Visibility.Collapsed,"disabling policy clears target");
        p.EditPolicy.SelectedIndex=1;
        p.TargetRepo.Text=requestRepo;
        p.ShowTable("desk2","另一桌","requests",snapshot,[member],[],false,callbacks,[],[]);
        Check(p.EditPolicy.SelectedIndex==0 && p.TargetRepo.Text=="","no cross-table dispatch draft");
        var next=snapshot with {Requests=[request with {Used=1,Limit=2}]};
        p.ShowTable("desk","协作","requests",next,[member],[],false,callbacks,[],[]);
        Check(p.EditPolicy.SelectedIndex==0 && p.TargetRepo.Text=="","no cross-version draft");
        var delivery=new RoundWorkPanel.Delivery(1,"test.txt","checksum",5,"验证",null,requestRepo);
        var copy=request with {Status="submitted",From="b",Versions=[delivery],Limit=2};
        p.ShowTable("desk","协作","requests",snapshot with {Requests=[copy]},[member,second],[],false,callbacks,[],[]);
        p.Destination.Text="artifact.txt";
        click(p.Submit);
        Check(p.ConfirmBody.Text.Contains(requestRepo) && !p.ConfirmBody.Text.Contains(member.Cwd!) &&
            p.ConfirmBody.Text.Contains(second.Cwd!),"share preview uses delivery root and receiving workspace");
        click(p.Reject);
        p.Feedback.Text="请核对单个版本";
        p.TaskTab.IsChecked=true;
        p.RequestTab.IsChecked=true;
        Check(p.Destination.Text=="artifact.txt" && p.Feedback.Text=="请核对单个版本",
            "restore share and revision drafts on return");
        p.ShowTable("other","另一桌","requests",snapshot with {Requests=[copy]},[member,second],[],false,callbacks,[],[]);
        Check(p.Destination.Text=="" && p.Feedback.Text=="","no shared paths across desks");
        p.ShowTable("desk","协作","requests",snapshot with {Requests=[copy]},[member,second],[],false,callbacks,[],[]);
        Check(p.Destination.Text=="artifact.txt" && p.Feedback.Text=="请核对单个版本",
            "draft restored after reopening same request");
        var replacement=copy with {Versions=[delivery with {Version=2}]};
        p.ShowTable("desk","协作","requests",snapshot with {Requests=[replacement]},[member,second],[],false,callbacks,[],[]);
        Check(p.Destination.Text=="" && p.Feedback.Text=="","no share or feedback draft across versions");
        var revised=copy with {Versions=[delivery,delivery with {Version=2,Path="rev2.txt"}]};
        p.ShowTable("desk","协作","requests",snapshot with {Requests=[revised]},[member,second],[],false,callbacks,[],[]);
        Check(p.HistoryToggle.Visibility==Visibility.Visible && p.HistoryRows.Items.Count==0,
            "only current delivery shown initially");
        click(p.HistoryToggle);
        Check(p.HistoryRows.Items.Count==1,"can reopen previous delivery");
        p.ShowTable("next","另一桌","requests",snapshot with {Requests=[copy]},[member,second],[],false,callbacks,[],[]);
        Check(p.HistoryRows.Items.Count==0 && p.HistoryToggle.Visibility==Visibility.Collapsed,"history scoped to selected ticket");
        var active=new RoundView.Execution("pending","b","乙","task","执行","正常",true,false,null,1,null);
        p.ShowTable("desk","协作","edits",snapshot,[member,second],[],false,callbacks,[active],[waiting]);
        click(p.Submit);
        click(p.ConfirmLocal);
        Check(saves.Count==2 && saves.Last().GetProperty("editId").GetString()==waiting.Id,"recheck while other seat works");
        p.ShowTable("desk","协作","edits",snapshot,[member],[],true,callbacks,[],[waiting]);
        Check(p.Submit.Visibility==Visibility.Collapsed && p.Notice.Text.Contains("git commit --only") &&
            p.Notice.Text.Contains("普通读取无需加锁"),"read-only edit history");

        p.ProgressTab.IsChecked=true;
        Check(p.Entries.Items.Count==0 && p.Heading.Text.Contains("还没有工作公示") &&
            p.NewItem.Visibility==Visibility.Collapsed && p.Form.Visibility==Visibility.Collapsed &&
            p.Submit.Visibility==Visibility.Collapsed,"older snapshot has no public status");
        var first=new RoundWorkPanel.WorkStatus(2,"席位甲","已结束","","",[],[],[],[],[],[],false);
        var secondJob=new RoundWorkPanel.WorkStatus(7,"席位乙","执行中","生成测试数据","产出清单",
            ["app.txt","b.txt"],["b.txt"],["abc123"],["等甲提供样例"],["甲需要清单"],["返回 report.txt"],false);
        p.ShowTable("desk","协作","progress",snapshot,[member,second],[],false,callbacks,[active],[waiting],[first,secondJob]);
        p.Entries.SelectedIndex=1;
        p.Measure(new Size(860,560));
        p.Arrange(new Rect(0,0,860,560));
        p.UpdateLayout();
        string[] Texts()=>p.Rows.Items.Cast<object>().Select(row=>JsonSerializer.SerializeToElement(row)
            .GetProperty("Text").GetString()!).ToArray();
        Check(p.ProgressTab.ActualWidth>=65 && p.EditTab.ActualWidth>=50 && p.Heading.Text.Contains("#7") &&
            p.Notice.Text.Contains("自报") && p.NewItem.Visibility==Visibility.Collapsed && p.Submit.Visibility==Visibility.Collapsed &&
            Texts().SequenceEqual(["生成测试数据","产出清单","等甲提供样例","甲需要清单","返回 report.txt","app.txt\nb.txt","b.txt","abc123"]),
            "progress detail stays read-only during execution");
        p.Sheet.ScrollToVerticalOffset(48);
        p.UpdateLayout();
        var offset=p.Sheet.VerticalOffset;
        p.RefreshProgress([first,secondJob with {Cycle=true,Output="新版清单"}]);
        p.UpdateLayout();
        Check(offset>0 && p.Sheet.VerticalOffset==offset && p.Entries.SelectedIndex==0 && p.Heading.Text.Contains("#7") &&
            p.CycleWarning.Visibility==Visibility.Visible && Texts().Contains("新版清单"),"cycle update retains selection and scroll");
        p.RefreshProgress([first,secondJob with {State="已结束",Waiting=[],Incoming=[],GitFiles=[],Files=[]}]);
        p.RefreshExecutions(snapshot,[]);
        Check(p.Entries.SelectedIndex==1 && p.Heading.Text.Contains("已结束") &&
            p.CycleWarning.Visibility==Visibility.Collapsed && Texts().Contains("返回 report.txt") &&
            !Texts().Contains("b.txt"),"finished task retains handoff without stale grants");
        p.ShowTable("other","另一桌","progress",snapshot,[member],[],true,callbacks,[],[]);
        Check(p.Entries.Items.Count==0 && p.Rows.Items.Count==0,"no cross-table progress");

        JsonElement Command(string? mode,string? repo)=>JsonSerializer.SerializeToElement(
            RoundView.WorkPreviewCommand("desk",new {kind="task"},mode,repo));
        Check(!Command(null,taskRepo).TryGetProperty("targetRepo",out _) &&
            !Command("normal",null).TryGetProperty("nativeReview",out _) &&
            !Command("normal",null).TryGetProperty("targetRepo",out _) &&
            Command("strict",taskRepo).GetProperty("targetRepo").GetString()==taskRepo,"selection on preview envelope only");
        var enabled=JsonSerializer.SerializeToElement(RoundView.WorkPreviewCommand("desk",new {kind="task"},null,null,true));
        Check(enabled.GetProperty("nativeReview").GetBoolean() && !enabled.TryGetProperty("editMode",out _) &&
            !enabled.GetProperty("work").TryGetProperty("nativeReview",out _),"approval independent from edits");
        string Describe(string? cwd,string? actual,string? input)=>RoundView.RepoPreview(
            JsonSerializer.SerializeToElement(new {targetRepo=actual}),JsonSerializer.SerializeToElement(new {cwd}),
            member,"strict",input);
        var details=Describe(member.Cwd,requestRepo,taskRepo);
        Check(details.Contains(member.Cwd!) && details.Contains(requestRepo) && details.Contains(taskRepo) &&
            details.Contains("权限不变") && details.Contains("同桌同仓库"),"show session, requested and resolved root and shared scope");
        foreach(var invalid in new[]{(member.Cwd,(string?)null),(second.Cwd,requestRepo),(member.Cwd,"relative")}) {
            try {Describe(invalid.Item1,invalid.Item2,taskRepo);}
            catch(InvalidOperationException) {continue;}
            throw new IOException("Unknown edit repository accepted");
        }
    }

    private static void CheckMeeting()
    {
        static void Check(bool value,string message) {
            if(!value) throw new IOException("Meeting "+message);
        }
        static void Layout(Window window) {
            var content=(FrameworkElement)window.Content;
            content.Measure(new Size(540,430));
            content.Arrange(new Rect(0,0,540,430));
            content.UpdateLayout();
        }
        var host=new RoundView.Session("a","test-owner","agy","原任务",@"X:\work",null,0,"甲","Antigravity App");
        var first=new RoundView.Session("b","test-one","codex","第一条原会话",@"X:\work",null,0,"乙","Codex");
        var last=first with {Key="c", Id="test-two", Label="丙"};
        RoundView.Session[] seats=[host,first,last];
        var dialog=new MeetingWindow(seats,"a",false);
        Layout(dialog);
        var checks=dialog.Rows.Children.OfType<CheckBox>().ToArray();
        Check(checks.Length==2 && !checks.Any(c=>c.IsChecked==true) && !dialog.Preview.IsEnabled &&
            dialog.Selection==null && dialog.Wake.IsChecked!=true,"default off and no self-selection");
        foreach(var box in checks) box.IsChecked=true;
        Check(dialog.Preview.IsEnabled && (int)dialog.Limit.SelectedItem==1,"bounded default");
        dialog.Limit.SelectedIndex=1;
        dialog.Wake.IsChecked=true;
        Check(dialog.Count.Text.Contains("额外 3 次"),"callback included");
        checks[0].IsChecked=false;
        Check(dialog.Count.Text.Contains("额外 2 次") && dialog.Limit.Items.Count==1,"decreasing limit");
        dialog.Close();
        var scope=new MeetingScope(["b"],1,true);
        var edit=new MeetingWindow(seats,"a",false,scope);
        Check(edit.Remove.Visibility==Visibility.Visible && edit.Wake.IsChecked==true &&
            edit.Rows.Children.OfType<CheckBox>().Single(c=>c.IsChecked==true).Tag.ToString()=="b","grant editable");
        edit.Close();
        var settings=new MeetingWindow(seats,"a",false,new(["b"],1,false),taskSettings:true);
        Layout(settings);
        Check(settings.Scope.Text.Contains("任务") && settings.Wake.Visibility==Visibility.Collapsed &&
            settings.Preview.IsEnabled && settings.Remove.Visibility==Visibility.Visible,"persistent directed scope");
        settings.Close();
        var outside=new MeetingWindow(seats,"a",true);
        Layout(outside);
        foreach(var box in outside.Rows.Children.OfType<CheckBox>()) box.IsChecked=true;
        Check(outside.TaskOptions.Visibility==Visibility.Collapsed && outside.Count.Text.Contains("共 3 次"),"external budget");
        outside.Close();
        var now=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var item=new RoundHelpWindow.Entry("H-abcdef123456",now,now+60000,"未经核实","原文","pending",true);
        var inbox=new RoundHelpWindow(new([item,item with {Meeting=false}],0),seats,"测试",false);
        Layout(inbox);
        Check(inbox.IsMeeting && !inbox.Preview.IsEnabled && inbox.Recipient.SelectedIndex<0,"no automatic owner");
        inbox.Recipient.SelectedIndex=1;
        Check(inbox.RecipientKey=="b" && inbox.Preview.IsEnabled && inbox.ProposalText=="原文","select recipient");
        inbox.Proposals.SelectedIndex=1;
        Check(!inbox.IsMeeting && !inbox.Preview.IsEnabled && inbox.Recipient.SelectedIndex<0,"switching clears choice");
        inbox.Close();
        var paused=new RoundHelpWindow(new([item],0),seats,"测试",true);
        Check(!paused.Recipient.IsEnabled && !paused.Preview.IsEnabled && paused.Decline.IsEnabled,"paused");
        paused.Close();
        var normal=JsonSerializer.SerializeToElement(RoundView.WorkPreviewCommand("desk",new {kind="task"},null,null));
        var task=JsonSerializer.SerializeToElement(RoundView.WorkPreviewCommand("desk",new {kind="task"},null,null,false,scope));
        var inherited=JsonSerializer.SerializeToElement(RoundView.WorkPreviewCommand("desk",new {kind="task"},null,null,useSaved:true));
        Check(inherited.GetProperty("useSaved").GetBoolean() && !inherited.TryGetProperty("meeting",out _) &&
            !normal.TryGetProperty("useSaved",out _),"saved scope may be excluded for one task");
        Check(!normal.TryGetProperty("meeting",out _) && task.GetProperty("meeting").GetProperty("wake").GetBoolean() &&
            !task.GetProperty("work").TryGetProperty("meeting",out _),"no latent permissions");
        object Target(RoundView.Session seat,int number,string route)=>new {key=seat.Key,number,route,label=seat.Label,id=seat.Id,cwd=seat.Cwd};
        var b=Target(first,2,"queue");
        var a=Target(host,1,"sidecar");
        JsonElement Data(object[] targets,int extra=2)=>JsonSerializer.SerializeToElement(new {owner="a",limit=1,wake=true,extra,targets});
        var preview=RoundView.DescribeMeeting(Data([b]),seats,"a",scope,false);
        var prompt=RoundView.DescribeMeeting(Data([b,a]),seats,"a",scope,true);
        Check(preview.Queue && preview.Calls==2 && preview.Text.Contains(first.Id) &&
            prompt.Queue && prompt.Text.Contains(host.Id) && prompt.Text.Contains("回传 1 次"),"scope and routes");
        foreach(var invalid in new[]{Data([a,b]),Data([b]),Data([b,a],1),Data([Target(last,2,"exec"),a]),
            Data([Target(first,2,"sidecar"),a]),Data([b,Target(host with {Cwd="changed"},1,"sidecar")])}) {
            try {RoundView.DescribeMeeting(invalid,seats,"a",scope,true);}
            catch(InvalidOperationException) {continue;}
            throw new IOException("Mismatched meeting accepted");
        }
    }

    private static void CheckApprovals(Action<Button> click)
    {
        static void Check(bool condition,string step)
        {
            if(!condition) throw new IOException("Approval panel "+step);
        }
        var p=new ApprovalPanel {Visibility=Visibility.Collapsed};
        var sent=new List<JsonElement>();
        p.Decided+=command=>sent.Add(JsonSerializer.SerializeToElement(command));
        var end=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()+120000;
        var a=new ApprovalPanel.Card("approve-a","a",1,"席位甲","codex","session-a","Bash",
            "private operation",@"X:\docs",end,"成员说明",@"X:\repo");
        var b=new ApprovalPanel.Card("approve-b","b",2,"席位乙","agy","session-b","run_command",
            "second command",@"X:\work",end);
        p.Update("desk",[a,b]);
        Check(p.Caption!.Contains("2") && p.Caption.Contains("席位甲") && !p.Caption.Contains(a.Command!),"private banner");
        p.Open();
        p.Measure(new Size(860,550));
        p.Arrange(new Rect(0,0,860,550));
        p.UpdateLayout();
        Check(p.IsOpen && p.Queue.Items.Count==2 && p.Command.Text==a.Command &&
            p.Allow.IsEnabled && !p.Allow.IsDefault && p.Deny.IsEnabled && p.Command.ActualWidth>=280 &&
            p.Remaining.ActualWidth>0 && p.Repo.Text.Contains(a.TargetRepo!) && p.Reason.Text==a.Reason &&
            p.EscalationNotice.Visibility==Visibility.Collapsed,
            "single explicit decision and visible scope");
        var elevated=a with {Id="outside",Escalated=true,Command=new string('x',4096),Reason=new string('y',512)};
        p.Update("desk",[a,b,elevated]);
        p.Queue.SelectedIndex=2;
        p.Measure(new Size(860,550));
        p.Arrange(new Rect(0,0,860,550));
        p.UpdateLayout();
        Check(p.EscalationNotice.Visibility==Visibility.Visible && p.EscalationNotice.ActualHeight>0 &&
            p.EscalationNotice.Text.Contains("沙箱外执行") && p.EscalationNotice.Text.Contains("仅本次"),
            "explicit escalation remains visible with long command and reason");
        p.Queue.SelectedIndex=1;
        Check(p.EscalationNotice.Visibility==Visibility.Collapsed,"desktop card clears escalation");
        p.Queue.SelectedIndex=2;
        p.Update("desk",[a,b,elevated with {Escalated=false}]);
        Check(!p.Allow.IsEnabled && p.Queue.SelectedIndex==-1 && p.EscalationNotice.Visibility==Visibility.Collapsed,
            "permission change expires selection");
        var outside=b with {Id="agy-outside",Escalated=true};
        var locateOutside=outside with {Id="agy-locate",NativeOnly=true,CanLocate=true,Tool="native_tool",
            Command="反重力窗口已最小化，或审批控件未完整显示。"};
        p.Update("desk",[outside,locateOutside,a]);
        p.Queue.SelectedIndex=0;
        Check(p.Allow.IsEnabled && p.Deny.IsEnabled && p.EscalationNotice.Visibility==Visibility.Visible &&
            p.EscalationNotice.Text.Contains("沙箱外执行") && p.EscalationNotice.Text.Contains("仅本次"),
            "desktop outside-sandbox decision scope");
        p.Queue.SelectedIndex=1;
        Check(p.Locate.IsEnabled && !p.Allow.IsEnabled && !p.Deny.IsEnabled &&
            p.EscalationNotice.Visibility==Visibility.Visible && p.EscalationNotice.Text.Contains("原窗口") &&
            p.Command.Text.Contains("最小化"),"desktop location reason and outside-sandbox scope");
        p.Update("desk",[a,b]);
        p.Queue.SelectedIndex=0;
        p.Update("desk",[b,a]);
        Check(p.Command.Text==a.Command && p.Queue.SelectedIndex==1,"unrelated refresh preserves selection");
        p.Update("desk",[b,a with {Command="changed"}]);
        Check(!p.Allow.IsEnabled && !p.Deny.IsEnabled && p.Command.Text=="" && p.Queue.SelectedIndex==-1,
            "changed input expires selection");
        p.Queue.SelectedIndex=0;
        Check(p.Command.Text==b.Command && p.Notice.Text.Contains("脚本"),"desktop script is disclosed");
        click(p.Deny);
        var command=sent.Single();
        Check(command.GetProperty("op").GetString()=="round.approvalDecide" &&
            command.GetProperty("approvalId").GetString()==b.Id && command.GetProperty("messageId").GetString()==b.MessageId &&
            command.GetProperty("choice").GetString()=="deny" && command.GetProperty("peer").GetString()=="desk" &&
            command.GetProperty("confirmed").GetBoolean() && !command.TryGetProperty("command",out _) &&
            p.Queue.SelectedIndex==-1 && !p.Allow.IsEnabled,"only the reviewed operation");
        p.Update("desk",[a,b]);
        Check(p.Queue.Items.Count==1 && p.Queue.SelectedIndex==-1,"late card not reopened");
        p.Queue.SelectedIndex=0;
        p.Update("desk",[a with {ExpiresAt=0}]);
        Check(!p.Allow.IsEnabled && p.Caption==null && p.Command.Text=="","expired request");
        p.Update("desk",[a]);
        p.Queue.SelectedIndex=0;
        click(p.Allow);
        Check(sent.Count==2 && sent[1].GetProperty("choice").GetString()=="allow" &&
            sent[1].GetProperty("approvalId").GetString()==a.Id && p.Caption==null,"single-use permission");
        var file=b with {Id="file",Tool="read_file",Command=null,FilePath=@"X:\repo\"+new string('x',160)+".mjs"};
        foreach(var (tool,label) in new[]{("read_file","读取文件"),("view_file","读取文件"),("write_file","写入文件"),("edit_file","修改文件")}) {
            p.Update("desk",[file with {Tool=tool}]);
            p.Queue.SelectedIndex=0;
            Check(p.Operation.Text.Contains(label) && p.Command.Text==file.FilePath && !p.Allow.IsEnabled && !p.Deny.IsEnabled &&
                p.Locate.Visibility==Visibility.Collapsed && p.Notice.Text.Contains("原窗口"),"file tools never grant access "+tool);
        }
        p.Update("desk",[file with {Tool="edit_file",FilePath=@"X:\repo\changed.mjs"}]);
        Check(p.Queue.SelectedIndex==-1 && !p.Allow.IsEnabled && p.Command.Text=="","file change cancels selection");
        p.Update("desk",[b with {Tool="future_tool",Command="untrusted"}]);
        p.Queue.SelectedIndex=0;
        Check(!p.Allow.IsEnabled && !p.Deny.IsEnabled && !p.Locate.IsEnabled && !p.Command.Text.Contains("untrusted") &&
            p.Notice.Text.Contains("原窗口"),"unknown operation without flags stays in the original app");
        var native=file with {Id="native",NativeOnly=true,CanLocate=true};
        var other=a with {Id="other",NativeOnly=true,CanLocate=true,Tool="native_tool",Command="请核对原应用权限"};
        p.Update("desk",[native,other]);
        p.Queue.SelectedIndex=0;
        p.Measure(new Size(860,550));
        p.Arrange(new Rect(0,0,860,550));
        p.UpdateLayout();
        Check(p.Allow.Visibility==Visibility.Collapsed && p.Deny.Visibility==Visibility.Collapsed &&
            !p.Allow.IsEnabled && !p.Deny.IsEnabled && p.Command.Text==native.FilePath &&
            p.Command.ActualHeight>30 && p.Locate.ActualWidth>60 && !p.Locate.IsDefault &&
            p.Notice.Text.Contains("原窗口") && !p.Caption!.Contains(native.FilePath!),"file location without approval");
        p.Allow.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        p.Deny.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        p.Queue.SelectedIndex=1;
        Check(p.Locate.Visibility==Visibility.Collapsed && !p.Allow.IsEnabled && p.Command.Text==other.Command &&
            !p.Operation.Text.Contains("命令"),"unknown native request never becomes a command");
        p.Locate.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        p.Queue.SelectedIndex=0;
        p.Update("desk",[native with {CanLocate=false},other]);
        p.Locate.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Check(sent.Count==2 && p.Queue.SelectedIndex==-1,"no hidden or stale action");
        p.Update("desk",[native,other]);
        p.Queue.SelectedIndex=0;
        click(p.Locate);
        var location=sent.Last();
        Check(sent.Count==3 && location.EnumerateObject().Count()==5 &&
            location.GetProperty("op").GetString()=="round.approvalLocate" &&
            location.GetProperty("approvalId").GetString()==native.Id && location.GetProperty("peer").GetString()=="desk" &&
            location.GetProperty("messageId").GetString()==native.MessageId && location.GetProperty("confirmed").GetBoolean() &&
            p.Notice.Text.Contains("不授权") && p.Queue.SelectedIndex==-1,"location only");
        p.Update("desk",[native,other,b with {Id="after-probe"}]);
        p.Locate.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Check(sent.Count==3 && p.Queue.Items.Count==2 && p.Queue.SelectedIndex==-1 && !p.Allow.IsEnabled,
            "location cannot consume or select the new command");
        p.Queue.SelectedIndex=1;
        Check(p.Allow.IsEnabled && p.Command.Text==b.Command && p.Locate.Visibility==Visibility.Collapsed,
            "new command requires explicit selection");
        p.Update(null,[]);
        Check(!p.IsOpen && p.Queue.Items.Count==0 && p.Command.Text=="","clear at disconnect");
    }

    // Synthetic transport only. No Git process, folder picker or real repo.
    private static async Task CheckBatchesAsync(Action<Button> click,Func<Func<bool>,Task> wait)
    {
        const string id="abcdef12", instruction="请审查文件差异，确认后圆桌执行合并。";
        const string patch="目标　main\n@@ -1 +1 @@\n-before\n+after";
        string? stage=null;
        string result="confirm";
        bool? deleteReview=null;
        var repo=@"X:\示例 目录\"+new string('甲',124);
        var data=new { id,root=repo,state="active",@base=new string('a',40),baseBranch="refs/heads/main",
            taskBranch="refs/heads/codex/task",reviewBranch="refs/heads/codex/review",
            instruction="",pendingAction="",detail="" };
        bool created=false;
        var gate=new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var calls=new List<JsonElement>();
        async Task<JsonElement> Send(object command)
        {
            var cmd=JsonSerializer.SerializeToElement(command);
            calls.Add(cmd);
            string Read(string name)=>cmd.GetProperty(name).GetString()!;
            if(Read("peer")!="desk") throw new IOException("foreign batch table");
            switch(Read("op")) {
                case "round.batchList":
                    return JsonSerializer.SerializeToElement(created?new[]{data}:[]);
                case "round.batchPreview":
                    var action=Read("action");
                    if(action=="start"?Read("root")!=repo:Read("batchId")!=id)
                        throw new IOException("batch identity");
                    if(action=="finish" && Read("message")=="未交接") throw new IOException("仍有文件未交接");
                    if(action=="merge") return JsonSerializer.SerializeToElement(new {
                        action,stage,token=stage=="trial"?"trial":"fast-forward",details=stage=="trial"?"试合范围":patch
                    });
                    if(action=="cleanup") return JsonSerializer.SerializeToElement(new {
                        action,token="proof-cleanup",deleteReview,details="清理范围"
                    });
                    return JsonSerializer.SerializeToElement(new {action,token="proof-"+action,details=
                        repo+"\n"+string.Join("\n",Enumerable.Repeat("提交与文件",40))});
                case "round.batchTrial":
                    if(!cmd.GetProperty("confirmed").GetBoolean() || Read("token")!="trial")
                        throw new IOException("trial confirmation missing");
                    return JsonSerializer.SerializeToElement(new {
                        action="merge",stage=result,token=result=="conflict"?"":"trial-result",
                        details=result=="conflict"?"冲突文件　A":patch
                    });
                case "round.batchApply":
                    if(!cmd.GetProperty("confirmed").GetBoolean()) throw new IOException("confirmation missing");
                    if(Read("token")=="proof-start") { await gate.Task; created=true; }
                    else if(Read("token")=="proof-finish") {
                        data=data with { state="pending",pendingAction="finish",detail="待核对上次收工" };
                        throw new IOException("连接中断");
                    } else if(Read("token") is "fast-forward" or "trial-result")
                        data=data with {state="merged",instruction="候选已合并"};
                    else if(Read("token")=="proof-cleanup") data=data with { state="closed" };
                    else if(Read("token")=="proof-archive") data=data with { state="archived" };
                    else throw new IOException("invalid token");
                    break;
                case "round.batchCheck" when Read("batchId")==id:
                    data=data with { state="review",instruction=instruction };
                    break;
                default: throw new IOException("unexpected batch operation");
            }
            return JsonSerializer.SerializeToElement(new {note="已处理",batch=data});
        }
        var d=new BatchWindow("desk","测试桌","",Send);
        void Check(bool ok,string step)
        {
            if(!ok) throw new IOException("Batch "+step+" "+d.Notice.Text);
        }
        void Layout()
        {
            var root=(FrameworkElement)d.Content;
            root.Measure(new Size(640,480));
            root.Arrange(new Rect(0,0,640,480));
            root.UpdateLayout();
        }
        try {
            await d.LoadAsync();
            d.Repository.Text=@"..\repo";
            click(d.Preview);
            Check(calls.Count==1 && d.Notice.Text.Contains("绝对路径"),"read-only opening");
            d.Repository.Text=repo;
            click(d.Preview);
            Layout();
            Check(calls.Count==2 && d.Details.Text.StartsWith(repo) && d.Details.ExtentHeight>d.Details.ViewportHeight &&
                d.Apply.ActualWidth>110 && !d.Apply.IsDefault && d.Selector.Visibility==Visibility.Collapsed,
                "scrollable review with explicit consent");
            click(d.Back);
            d.Apply.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            Check(calls.Count==2 && d.Repository.Text==repo,"cancelled token");
            click(d.Preview);
            click(d.Apply);
            d.Apply.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            Check(!d.Apply.IsEnabled && calls.Count==4,"duplicate confirmation");
            gate.SetResult(true);
            await wait(()=>d.Panel.IsEnabled);
            Layout();
            Check(calls.Count==5 && d.History.Items.Count==1 && d.Details.Text.Contains("原分支　main") &&
                d.Message.ActualWidth>320 && d.CancelBatch.IsEnabled,"active batch");
            click(d.CancelBatch);
            Check(d.Apply.Content.ToString()!.Contains("空任务分支"),"empty batch only");
            click(d.Back);
            d.Message.Text="多行\n说明";
            click(d.Preview);
            Check(calls.Count==6 && d.Notice.Text.Contains("单行"),"multiline message");
            d.Message.Text="未交接";
            click(d.Preview);
            Check(d.Notice.Text.Contains("仍有文件未交接") && d.Apply.Visibility==Visibility.Collapsed,
                "blocked batch");
            d.Message.Text="汇总本批次 🎉";
            click(d.Preview);
            Check(calls.Last().GetProperty("message").GetString()==d.Message.Text,"commit message");
            click(d.Apply);
            Check(!d.Preview.IsEnabled && !d.CancelBatch.IsEnabled && d.Notice.Text.Contains("刷新") &&
                calls.Count==9,"no automatic retry");
            click(d.Refresh);
            Check(d.Details.Text.Contains("待核对上次收工") && d.Preview.Content.ToString()=="核对 Git 结果",
                "interrupted operation");
            click(d.Preview);
            Check(d.Details.Text.Contains(instruction) && d.FinishForm.Visibility==Visibility.Collapsed &&
                d.Preview.Content.ToString()=="审查合并" && d.Cleanup.Visibility==Visibility.Visible,"review guidance");
            click(d.Archive);
            Check(d.Apply.Content.ToString()=="确认仅结束跟踪" && d.Notice.Text.Contains("保留批次记录"),
                "review without merging");
            click(d.Back);
            click(d.Cleanup);
            Check(d.Apply.Visibility==Visibility.Collapsed && d.Notice.Text.Contains("无法核实"),"missing cleanup scope");
            deleteReview=true;
            click(d.Cleanup);
            Check(d.Apply.Content.ToString()=="确认删除任务和候选分支","cleanup after external merge");
            click(d.Back);
            click(d.Preview);
            Check(d.Apply.Content.ToString()=="确认合并" && !d.Apply.IsDefault && d.Details.Text.Contains("+after") &&
                d.Cleanup.Visibility==Visibility.Collapsed && d.Notice.Text.Contains("15 分钟"),"fast-forward review");
            click(d.Back);
            d.Apply.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            Check(calls.Count(x=>x.GetProperty("op").GetString()=="round.batchApply")==2,"cancelled merge");
            click(d.Preview);
            click(d.Apply);
            Check(d.Heading.Text.Contains("已合并") && d.Preview.Content.ToString()=="预览清理临时分支" &&
                d.Cleanup.Visibility==Visibility.Collapsed && d.Archive.Visibility==Visibility.Visible,
                "merged without cleanup");
            click(d.Archive);
            Check(d.Apply.Content.ToString()=="确认仅结束跟踪","archive after merge");
            click(d.Back);
            click(d.Preview);
            Check(d.Apply.Content.ToString()=="确认删除任务和候选分支","deletion needs new consent");
            click(d.Apply);
            Check(d.Preview.Visibility==Visibility.Collapsed && d.Heading.Text.Contains("已清理") &&
                calls.Count(x=>x.GetProperty("op").GetString()=="round.batchApply")==4,"terminal state");
            data=data with {state="review",instruction=instruction};
            click(d.Refresh);
            stage="confirm";
            click(d.Preview);
            Check(d.Apply.Visibility==Visibility.Collapsed && d.Notice.Text.Contains("无法核实"),"unsolicited trial result");
            stage="trial";
            result="unknown";
            click(d.Preview);
            click(d.Apply);
            Check(d.Apply.Visibility==Visibility.Collapsed && d.Notice.Text.Contains("无法核实"),"unknown trial result");
            result="conflict";
            click(d.Preview);
            Check(d.Apply.Content.ToString()=="确认试合" && d.Notice.Text.Contains("不改分支"),"trial consent");
            click(d.Apply);
            Check(d.Details.Text.Contains("冲突文件") && d.Apply.Visibility==Visibility.Collapsed &&
                d.Back.Visibility==Visibility.Visible,"conflict without merge consent");
            d.Apply.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            click(d.Back);
            result="confirm";
            click(d.Preview);
            click(d.Apply);
            Check(d.Apply.Content.ToString()=="确认合并" && d.Details.Text.Contains("+after") &&
                calls.Count(x=>x.GetProperty("op").GetString()=="round.batchApply")==4,"trial never merges");
            click(d.Apply);
            Check(d.Heading.Text.Contains("已合并") && calls[^2].GetProperty("token").GetString()=="trial-result",
                "separate merge consent");
            deleteReview=false;
            click(d.Preview);
            Check(d.Apply.Content.ToString()=="确认仅删除任务分支","trial merge retains original candidate");
            click(d.Back);
            data=data with {state="active",instruction=""};
            click(d.Refresh);
            click(d.Archive);
            click(d.Apply);
            Check(d.Archive.Visibility==Visibility.Collapsed && d.Preview.Visibility==Visibility.Collapsed &&
                d.CancelBatch.Visibility==Visibility.Collapsed && d.Heading.Text.Contains("已结束跟踪"),
                "archive active batch");
        }
        finally { gate.TrySetResult(true); d.Close(); }
    }

    private static async Task CheckDeskAsync(string home, Action<Button> click, Func<Func<bool>,Task> wait,
        Func<DependencyObject,IEnumerable<Button>> buttons,bool parallel,bool preview,bool extension=false)
    {
        var dir=Path.Combine(home,extension?"extension-panel":parallel?"parallel-panel":"work-panel");
        await SeedAsync(dir,parallel,extension);
        var win=new MainWindow();
        var round=win.Round;
        var panel=round.WorkPanel;
        var root=(FrameworkElement)win.Content;
        void Layout()
        {
            root.Measure(new Size(900,620));
            root.Arrange(new Rect(0,0,900,620));
            root.UpdateLayout();
        }
        bool Shown(Button button)
        {
            // IsVisible is false everywhere when the window is never shown.
            for(DependencyObject? item=button;item!=null;item=VisualTreeHelper.GetParent(item)) {
                if(item is UIElement element && element.Visibility!=Visibility.Visible) return false;
                if(item==round) return true;
            }
            return false;
        }
        Button[] VisibleActions(DependencyObject parent,string text)=>
            buttons(parent).Where(b=>b.Content?.ToString()==text && Shown(b)).ToArray();
        static IEnumerable<MessageBody> Messages(DependencyObject parent)
        {
            for(int i=0;i<VisualTreeHelper.GetChildrenCount(parent);i++) {
                var child=VisualTreeHelper.GetChild(parent,i);
                if(child is MessageBody m) yield return m;
                else foreach(var nested in Messages(child)) yield return nested;
            }
        }
        void Check(bool ok,string step)
        {
            if(!ok) throw new IOException($"Work panel {step}: {round.Status.Text} {panel.Notice.Text}");
        }
        async Task Press(Button button)
        {
            click(button);
            await wait(()=>!round.Busy);
        }
        try {
            await win.StartAsync(dir);
            await wait(()=>!win.Chat.Busy && win.Chat.Entries.Items.Count==1);
            win.Chat.Entries.SelectedIndex=0;
            await wait(()=>!round.Busy && round.Title.Text=="协作测试");
            Layout();
            if(round.SeatsFrame.Visibility!=Visibility.Visible) {
                click(round.SettingsToggle);
                Layout();
            }
            if(extension) {
                int posts=round.Feed.Items.Count;
                Check(Shown(round.Again) && Shown(round.AgainCustom) && round.Again.IsEnabled &&
                    round.Again.Content.ToString()=="再聊 2 次" && !round.Active,"automatic stop after reopening");
                if(preview) DesktopSmoke.Capture(win,"again.png",910);
                round.Draft.Text="新问题";
                Check(!Shown(round.Again),"no surprise sharing of draft");
                round.Draft.Clear();
                await Press(round.Again);
                Layout();
                Check(round.ReviewTitle.Text.Contains("最多再聊 2 次") && round.Details.Text.Contains("总上限 2 → 4") &&
                    round.Details.Text.Contains("每席上限 1 → 2") && round.Details.Text.Contains("不限整轮") &&
                    round.Details.Text.Contains("**涉及范围**") && !round.Details.Text.Contains("私有回报") &&
                    round.Confirm.Content.ToString()=="确认续聊" && round.Confirm.IsEnabled,"extension consent");
                if(preview) DesktopSmoke.Capture(win,"again-preview.png",910);
                click(buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
                click(round.AgainCustom);
                round.AgainCount.Text="0";
                await Press(round.Again);
                Check(round.Review.Visibility!=Visibility.Visible && round.Status.Text.Contains("至少 1 次"),"no zero-turn preview");
                round.AgainCount.Text="1";
                await Press(round.Again);
                Check(round.ReviewTitle.Text.Contains("最多再聊 1 次") && round.Details.Text.Contains("总上限 2 → 3") &&
                    !round.Active && round.Feed.Items.Count==posts,"independent continuation slice");
                click(buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
                await Press(round.Minutes);
                Layout();
                Check(round.MinuteBody.Child is RichTextBox && round.MinuteBody.Text.Contains("**涉及范围**") &&
                    !round.MinuteBody.Text.Contains("私有回报"),"formatted public minutes preserve source");
                if(preview) DesktopSmoke.Capture(win,"minutes-markdown.png",910);
                return;
            }
            if(parallel) {
                if(preview) DesktopSmoke.Capture(win,"running.png",900,620);
                await round.CheckInboxAsync();
                Check(round.Review.Visibility==Visibility.Visible && round.ReviewTitle.Text.Contains("Codex 2") && !round.Active,
                    "workbench second receipt opens a review only");
                click(buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
                round.ExecutionTools.IsExpanded=true;
                Layout();
                var inspect=VisibleActions(round.ExecutionSeats,"查看投递");
                Check(inspect.Length==2 && inspect[0].Tag is string && !Equals(inspect[0].Tag,inspect[1].Tag) &&
                    !Shown(round.Inspect) && !Shown(round.Recover) && !round.ChatMode.IsEnabled &&
                    Shown(round.Tasks),"per-seat receipts after restart");
                string first=(string)inspect[0].Tag,second=(string)inspect[1].Tag;
                await round.SimulateReviewAsync(first,second);
                round.CheckLiveBoard(first,Layout);
                await round.SimulateActiveAsync(first,second);
                round.ActivateQuickOrders();
                Layout();
                Check(round.Back.IsEnabled && round.DeskList.IsEnabled && round.ShelfNew.IsEnabled &&
                    !Shown(round.Stop) && !Shown(round.Remind) &&
                    VisibleActions(round.ExecutionSeats,"停止等待").Length==2 && Shown(round.WorkProgress) &&
                    round.WorkProgress.IsEnabled && !round.Batches.IsEnabled,"independent stop and progress");
                var targets=VisibleActions(round.ExecutionSeats,"@ 选席");
                Check(targets.Length==2 && targets[1].Tag is string,"running seat shortcuts");
                click(targets[1]);
                round.QuickInput.AppendText("先停下检查版本");
                Check(round.QuickPreview.Content.ToString()=="预览转向" && round.QuickPreview.IsEnabled &&
                    round.QuickHint.Text.Contains("Codex 2") && !Shown(round.QuickOptions),"redirect to running seat");
                await round.SimulateActiveAsync(first);
                Check(!round.QuickPreview.IsEnabled && round.QuickInput.Text.Contains("先停下检查版本"),
                    "stale redirect cannot become a new task");
                click(round.QuickClear);
                await round.SimulateActiveAsync(first,second);
                Layout();
                await Press(round.WorkProgress);
                Layout();
                Check(panel.ProgressTab.IsChecked==true && panel.Entries.Items.Count==2 && panel.Heading.Text.Contains("待核对") &&
                    !Shown(panel.NewItem) && !Shown(panel.Submit),
                    "direct progress entry while running");
                await Press(VisibleActions(panel,"返回圆桌").Single());
                Layout();
                click(VisibleActions(round.ExecutionSeats,"提醒收尾…").Single(b=>Equals(b.Tag,second)));
                Check(round.ReviewTitle.Text.Contains("Codex 2") && round.Details.Text.Contains(second) &&
                    round.Confirm.IsEnabled,"reminder bound to second seat");
                await round.SimulateReviewAsync(first,second);
                Layout();
                Check(Shown(round.ReviewPending) && round.ReviewPending.Content.ToString()!.Contains("待审批 2") &&
                    round.ReviewPending.ActualWidth>=600,"pending entry while reviewing another action");
                click(round.ReviewPending);
                Layout();
                Check(round.Approvals.IsOpen && round.Approvals.Queue.Items.Count==2 &&
                    round.Approvals.Heading.Text.Contains("协作测试") && !round.DeskList.IsEnabled &&
                    round.Approvals.Command.Text=="模拟操作 "+first && !round.Confirm.IsEnabled &&
                    !round.Details.Text.Contains("模拟操作"),"local detail overlay leaves reminder intact");
                await round.SimulateReviewAsync(second);
                Check(!round.Approvals.Allow.IsEnabled && round.Approvals.Command.Text=="" &&
                    round.Approvals.Queue.Items.Count==1,"finished seat never switches approval to neighbour");
                click(round.Approvals.Back);
                Check(!round.Approvals.IsOpen && round.Confirm.IsEnabled && round.Details.Text.Contains(second),
                    "other reminder restored without submitting it");
                await round.SimulateActiveAsync(first);
                Check(!Shown(round.ReviewPending),"no live approvals");
                Check(round.Confirm.Visibility==Visibility.Collapsed && round.ReviewTitle.Text.Contains("失效"),
                    "old reminder expired");
                click(buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
                Layout();
                await Press(VisibleActions(round.ExecutionSeats,"查看投递").Single());
                Check(round.Details.Text.Contains("并行任务 2") && !round.Details.Text.Contains("并行任务 1") &&
                    round.Confirm.IsEnabled,"inspect and dismiss while another is running");
                await Press(round.Confirm);
                Layout();
                Check(Equals(VisibleActions(round.ExecutionSeats,"查看投递").Single().Tag,first),
                    "dismissed only the inspected task");
                await round.SimulateActiveAsync(first);
                await Press(round.Tasks);
                click(panel.NewItem);
                Check(panel.ToSeat.SelectedIndex==1,"prefer unoccupied seat");
                panel.ToSeat.SelectedIndex=0;
                Check(!panel.Submit.IsEnabled,"reject occupied seat");
                panel.ToSeat.SelectedIndex=1;
                panel.Goal.Text="只读验证";
                panel.Scope.Text="只查看";
                panel.Acceptance.Text="说明验证过程";
                await round.SimulateActiveAsync();
                Check(panel.Goal.Text=="只读验证" && panel.Scope.Text=="只查看" &&
                    panel.Acceptance.Text=="说明验证过程" && panel.ToSeat.SelectedIndex==1,
                    "a different seat's status change preserved draft and recipient");
                await round.SimulateActiveAsync(first);
                await Press(panel.Submit);
                Check(Shown(round.Confirm) && round.Confirm.IsEnabled && round.Details.Text.Contains("Codex 2"),
                    "preview another task while the first is running");
                click(buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
                panel.RequestTab.IsChecked=true;
                panel.Goal.Text="隔离协作";
                panel.Scope.Text="只查看";
                panel.Acceptance.Text="说明验证结果";
                await Press(panel.Submit);
                Check(panel.Heading.Text.Contains("R-001") && !Shown(panel.CancelRequest),
                    "register but do not change prior requests during execution");
                await Press(panel.Submit);
                Check(Shown(round.Confirm) && round.Confirm.IsEnabled && round.Details.Text.Contains("R-001"),
                    "preview additional dispatch without a model call");
                return;
            }
            await round.CheckNavigationAsync(Layout);
            Layout();
            Check(round.AutoOrder.IsChecked==true && round.Sequence.Text=="1 2" && round.Closing.IsChecked!=true &&
                round.TotalLimit.Text=="30" && round.RoundLimit.SelectedIndex==2 &&
                VisibleActions(round.Order,"跳过").Length==2 && VisibleActions(round.Order,"点名").Length==2 &&
                VisibleActions(round.Feed,"引用").Length==2,"public discussion controls");
            if(preview) DesktopSmoke.Capture(win,"topic.png",900,620);
            await Press(round.ChatMode);
            Check(win.Title=="协作测试 · 闲聊 · YuanTable","chat title");
            Check(round.Sequence.Text=="1 2" && round.Closing.IsChecked==false,"chat defaults");
            await Press(round.ExecuteMode);
            Layout();
            Check(win.Title=="协作测试 · 执行 · YuanTable","execution title");
            await round.CheckWorkDraftsAsync();
            await round.CheckChannelsAsync();
            await round.CheckBoardAsync(Layout,preview?win:null);
            Layout();
            var shortcuts=VisibleActions(round.Order,"@ 选席");
            if(preview) DesktopSmoke.Capture(win,"execute.png",900,620);
            var bottom=round.QuickPreview.TranslatePoint(new Point(0,round.QuickPreview.ActualHeight),round.ComposerScroll).Y;
            Check(bottom<=round.ComposerScroll.ActualHeight+1 && bottom>0,
                $"Dispatch preview below the fold: {bottom} vs {round.ComposerScroll.ActualHeight}");
            Check(!round.ExecutionTools.IsExpanded && !Shown(round.Batches) && Shown(round.StepAction),
                "Clean execution desk should start with a plan action and collapsed tools");
            round.ExecutionTools.IsExpanded=true;
            Layout();
            Check(Shown(round.Batches) && round.Batches.IsEnabled && round.Batches.ActualWidth>50,"Git batches in execution mode");
            Check(Shown(round.Requests) && !Shown(round.DiscussionRequests) && round.Agenda.Visibility==Visibility.Collapsed,
                "one request entry, no discussion settings during execution");
            Check(shortcuts.Length==2 && Shown(round.QuickPreview) && round.QuickInput.ActualWidth>260,"quick input visible");
            round.QuickInput.Text="@2 @1 先商量";
            Check(round.QuickNote.Text.Contains("先请 Codex 2") && round.QuickPreview.Content.ToString()=="预览分工",
                "plan starts at the first addressed seat, not the first in the roster");
            round.QuickInput.Text="检查草稿";
            click(shortcuts[1]);
            Check(round.QuickHint.Text.Contains("Codex 2") && round.QuickPreview.IsEnabled,"choose a specific seat");
            click(round.QuickOptions);
            if(preview) DesktopSmoke.Capture(win,"settings.png",900,620);
            round.QuickScope.Text="不要转给别人";
            round.QuickReview.IsChecked=true;
            Check(round.QuickNote.Text.Contains("圆桌审批开"),"approval setting reflected before preview");
            round.QuickPolicy.SelectedIndex=2;
            round.QuickRepo.Text=@"X:\任务仓";
            click(shortcuts[1]);
            Check(round.ScopeReset.Visibility==Visibility.Visible && round.QuickReview.IsChecked==false &&
                round.QuickPolicy.SelectedIndex==0 && round.QuickRepo.Text=="" && round.QuickScope.Text!="不要转给别人",
                "cleared scope and approval are announced on recipient change");
            click(shortcuts[1]);
            round.QuickScope.Text="仅看本轮数据";
            round.QuickReview.IsChecked=true;
            await Press(round.TopicMode);
            Layout();
            Check(win.Title=="协作测试 · 议题 · YuanTable","topic title");
            Check(round.AutoOrder.IsChecked==true && round.Sequence.Text=="1 2" && round.Closing.IsChecked!=true &&
                round.QuickDrawer.Visibility==Visibility.Collapsed && VisibleActions(round.Order,"@ 选席").Length==0,
                $"chat via execution restores automatic discussion (auto={round.AutoOrder.IsChecked}, order={round.Sequence.Text}, "+
                $"close={round.Closing.IsChecked}, drawer={round.QuickDrawer.Visibility}, shortcuts={VisibleActions(round.Order,"@ 选席").Length})");
            click(round.AgendaToggle);
            round.FixedOrder.IsChecked=true;
            click(round.ResetOrder);
            Check(round.Sequence.Text=="1 2 1" && round.Closing.IsChecked==true,"fixed mode supports manual closing");
            click(VisibleActions(round.Order,"跳过")[1]);
            Check(round.Sequence.Text=="1" && round.Closing.IsChecked!=true,"skip must not turn a lone proposal into a closing");
            round.PauseEach.IsChecked=true;
            round.History.SelectedItem="只发本轮";
            round.TotalLimit.Text="1";
            round.RoundLimit.SelectedIndex=2;
            round.Draft.Text="只向第二席提问";
            var called=VisibleActions(round.Order,"点名")[1];
            var recipient=(string)called.Tag;
            click(called);
            void CheckAgenda(string expected,string step)
            {
                Layout();
                Check(round.PauseEach.IsChecked==true && round.History.SelectedItem?.ToString()=="只发本轮" &&
                    round.TotalLimit.Text=="1" && round.RoundLimit.SelectedIndex==2 &&
                    round.Sequence.Text==expected && round.Closing.IsChecked!=true &&
                    (string)VisibleActions(round.Order,"点名")[int.Parse(expected)-1].Tag==recipient,step);
            }
            click(round.More);
            click(round.Rename);
            round.DeskName.Text="协作测试改名";
            await Press(round.SaveTable);
            Check(round.Title.Text=="协作测试改名","rename");
            CheckAgenda("2","rename kept explicit recipient and sharing scope");
            click(round.ArrangeSeats);
            Layout();
            await Press(VisibleActions(round.Order,"↓")[0]);
            CheckAgenda("1","reorder followed recipient identity and kept limits");
            Check(round.QuickInput.Text.Contains("@Codex 2") && round.QuickScope.Text=="仅看本轮数据" &&
                round.QuickReview.IsChecked!=true,"keep quick task but not approval on reorder");
            await Press(round.Preview);
            Check(round.Review.Visibility==Visibility.Visible && round.ReviewTitle.Text.Contains("1 次") &&
                round.Details.Text.Contains("动态顺序") && round.Details.Text.Contains("Codex 2") &&
                !round.Details.Text.Contains("Codex 1") && !round.Details.Text.Contains("公开建议"),
                "single-seat preview after reorder");
            click(buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
            await Press(round.Board);
            Check(panel.Visibility==Visibility.Visible && panel.Sources.Items.Count==2,"private records filtered");
            panel.ProgressTab.IsChecked=true;
            Check(panel.Entries.Items.Count==2 && panel.Heading.Text.Contains("Codex 2") &&
                panel.Heading.Text.Contains("已收到回报"),"completed task remains visible in topic mode");
            panel.Entries.SelectedIndex=1;
            Check(panel.Heading.Text=="Codex 1" && panel.Rows.Items.Count==0 && !Shown(panel.Submit),
                "idle seat has no made-up task");
            panel.BoardTab.IsChecked=true;
            foreach(var item in panel.Sources.Items) panel.Sources.SelectedItems.Add(item);
            panel.Goal.Text="两条原话的决定";
            await Press(panel.Submit);
            Check(panel.Entries.Items.Count==1 && panel.Rows.Items.Count==3 && Shown(panel.DecisionGoal),"decision and sources");
            Layout();
            click(buttons(panel.Rows).Last(b=>b.Content?.ToString()=="回到原话"));
            Check(panel.Visibility==Visibility.Collapsed,"jump to source");
            Layout();
            Check(round.BulletinHost.Content is RoundBulletinPanel side &&
                side.Decisions.Items.Count==1 && side.Decisions.Items[0] is RoundBulletinPanel.Entry {Detail:"两条原话的决定"},
                "only a confirmed public decision appears on the bulletin");
            var savedDecision=VisibleActions(round.Feed,"传达决定…").Single();
            var draft=round.Draft.Text;
            await Press(savedDecision);
            Check(round.Review.Visibility==Visibility.Visible && round.ReviewTitle.Text.Contains("1 席各回应一次") &&
                round.Details.Text.Contains("两条原话的决定") && round.Details.Text.Contains("Codex 2") &&
                !round.Details.Text.Contains("只向第二席提问") && !round.Details.Text.Contains("公开建议") &&
                !round.Details.Text.Contains("私有回报") && !round.Active,"saved decision shares no draft or surrounding messages");
            click(buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
            Check(round.Draft.Text==draft,"decision preview lost a separate topic draft");
            CheckAgenda("1","decision preview changed the selected speaker");
            await Press(round.Minutes);
            Check(round.MinuteSources.Items.Count==3 && round.Details.Text.Contains("两条原话的决定") &&
                !round.Details.Text.Contains("私有回报"),"minutes use public sources");
            Check(round.MinuteSources.SelectionBoxItem?.ToString()=="#1　议题","collapsed minutes topic label");
            Check(round.MinuteFrame.Visibility==Visibility.Visible && round.MinuteBody.Text==round.Details.Text &&
                round.MinuteBody.Text.Contains("公开建议 😂"),"minutes keep public emoji");
            round.MinuteSources.SelectedIndex=1;
            Check(round.MinuteSources.SelectionBoxItem?.ToString()=="#2　Codex 1","collapsed minutes speaker label");
            click(buttons(round.MinuteNav).Single());
            Check(round.Review.Visibility==Visibility.Collapsed && round.Status.Text.Contains("#2"),"minutes jump");
            await Press(round.ChatMode);
            CheckAgenda("1","changing to chat preserved narrowed scope");
            await Press(round.TopicMode);
            CheckAgenda("1","changing to topic preserved narrowed scope");

            click(round.More);
            Check(Shown(round.DiscussionRequests) && !Shown(round.Requests),"requests from topic actions");
            await Press(round.DiscussionRequests);
            Check(panel.Notice.Text.Contains("登记只生成编号") && !panel.Notice.Text.Contains("已达到调用上限"),
                "disabled parent during refresh is not a budget limit");
            if(preview) DesktopSmoke.Capture(win,"requests.png",900,620);
            panel.Goal.Text="准备一份报告";
            panel.Scope.Text="本工作区，只读";
            panel.Acceptance.Text="列出文件路径";
            await Press(panel.Submit);
            Check(panel.Entries.Items.Count==1 && panel.Heading.Text.Contains("R-001"),"create request");
            await Press(panel.SwitchMode);
            Check(panel.WorkMode.Text=="执行模式","explicit mode switch");
            Check(panel.EditSection.Visibility==Visibility.Visible && panel.EditPolicy.SelectedIndex==0,
                "default dispatch edit policy");
            await Press(panel.Submit);
            Check(round.Review.Visibility==Visibility.Visible && round.Details.Text.Contains("R-001") &&
                !round.Details.Text.Contains("私有回报") && !round.Details.Text.Contains("公开建议"),"dispatch isolation");
            Check(round.Details.Visibility==Visibility.Visible && round.MinuteFrame.Visibility==Visibility.Collapsed &&
                round.MinuteBody.Text=="","no minutes in permission preview");
            click(buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
            Check(panel.IsEnabled,"cancel dispatch preview");
            click(panel.CancelRequest);
            await Press(panel.ConfirmLocal);
            Check(panel.Heading.Text.Contains("已取消"),"cancel request");

            panel.TaskTab.IsChecked=true;
            Check(panel.Entries.Items.Count==1,"task report");
            panel.Entries.SelectedIndex=0;
            Layout();
            var bodies=Messages(panel.Rows).ToArray();
            Check(bodies.Any(b=>b.PlainText && b.Child is TextBox { Text:"**仅本桌**" }) &&
                  bodies.Any(b=>!b.PlainText && b.Child is RichTextBox && b.Text.Contains("**私有回报**")),
                  "render report only, preserve the authorized scope literally");
            if(preview) DesktopSmoke.Capture(win,"report-markdown.png",910);
            click(panel.NewItem);
            panel.Goal.Text="核对回执";
            panel.Scope.Text="只查看原文";
            panel.Acceptance.Text="描述缺口";
            await Press(panel.Submit);
            Check(round.Review.Visibility==Visibility.Visible && round.Details.Text.Contains("核对回执"),"task preview");
            click(buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
            click(buttons(panel).First(b=>b.Content?.ToString()=="返回圆桌"));
            Layout();
            Check(Shown(round.Tasks) && !VisibleActions(round.Order,"点名").Any() &&
                !VisibleActions(round.Order,"跳过").Any() && !VisibleActions(round.Feed,"引用").Any(),
                "discussion controls hidden during execution");
            await Press(round.Tasks);
            Check(panel.Goal.Text=="核对回执","task draft restored");
            await Press(VisibleActions(panel,"返回圆桌").Single());
            Check(round.QuickInput.Text=="@Codex 2 检查草稿" && round.QuickScope.Text=="仅看本轮数据" &&
                round.Draft.Text=="","hidden question draft must stay out of execution");
            round.ActivateQuickOrders();
            click(round.QuickOptions);
            Check(round.QuickSources.Items.Count==3,"only public source material");
            round.QuickSources.SelectedIndex=0;
            await Press(round.QuickPreview);
            Check(Shown(round.Confirm) && round.ReviewTitle.Text.Contains("Codex 2") &&
                round.Details.Text.Contains("仅看本轮数据") && round.Details.Text.Contains("两条原话的决定") &&
                !round.Details.Text.Contains("私有回报") && !round.Details.Text.Contains("只向第二席提问"),
                "explicit source, exact original seat and no draft leaks");
            click(buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
            click(round.QuickClear);
            round.QuickInput.Text="整理交接流程";
            Check(round.QuickPreview.Content.ToString()=="预览分工","unaddressed goal asks for planning");
            await Press(round.QuickPreview);
            Check(Shown(round.Confirm) && round.ReviewTitle.Text.Contains("协商分工") &&
                round.ReviewTitle.Text.Contains("Codex 2") && round.Details.Text.Contains("整理交接流程") &&
                !round.Details.Text.Contains("私有回报"),"only the first seat receives the first proposal");
            click(buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
            click(round.QuickPlans);
            Layout();
            await Press(VisibleActions(round.QuickOffers,"请 Codex 1 复核…").Single());
            Check(Shown(round.Confirm) && round.ReviewTitle.Text.Contains("复核分工") &&
                round.ReviewTitle.Text.Contains("Codex 1") && round.Details.Text.Contains("需保留原表单") &&
                round.Details.Text.Contains("公开建议") && !round.Details.Text.Contains("私有回报"),
                "existing proposal and sources sent only to next reviewer on confirmation");
            click(buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
            Layout();
            click(VisibleActions(round.QuickOffers,"拟定任务").Single());
            Check(round.QuickInput.Text=="提议目标" && round.QuickScope.Text=="建议范围" &&
                round.QuickHint.Text.Contains("Codex 1") && round.QuickReview.IsChecked!=true,"adopt single proposal without permissions");
            round.QuickScope.Text="本人允许的范围";
            await Press(round.QuickPreview);
            Check(Shown(round.Confirm) && round.ReviewTitle.Text.Contains("Codex 1") &&
                round.Details.Text.Contains("本人允许的范围") && !round.Details.Text.Contains("建议范围") &&
                !round.Details.Text.Contains("公开建议"),"adopted task keeps only edited fields");
            click(buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
            click(round.QuickClear);
            Check(round.QuickInput.Text=="整理交接流程","keep prior hand-written order");
            click(round.QuickPlans);
            Layout();
            Check(Shown(round.QuickPlans) && round.QuickDrawer.Visibility==Visibility.Visible,
                "proposal drawer visible before the plan ends");
            await round.SimulateOffersAsync(clearPlans:true);
            Layout();
            Check(!Shown(round.QuickPlans) && round.QuickDrawer.Visibility==Visibility.Collapsed &&
                round.QuickOffers.Items.Count==0 && Shown(round.QuickWakes) && round.QuickInput.Text=="整理交接流程",
                "closed plan clears only the proposal drawer, not pending wakes or typed orders");
            await round.SimulateOffersAsync();
            Check(Shown(round.QuickPlans) && round.QuickDrawer.Visibility==Visibility.Collapsed,
                "new proposal restores its button without opening the drawer");
            click(round.QuickWakes);
            Layout();
            click(VisibleActions(round.QuickOffers,"核对唤醒").Single());
            Check(round.QuickInput.Text=="交付已到" && round.QuickInput.IsReadOnly &&
                round.QuickPolicy.SelectedIndex==2 && !round.QuickPolicy.IsEnabled && round.QuickRepo.IsReadOnly &&
                round.QuickPreview.Content.ToString()=="预览唤醒","locked wake target and root, decision requires preview");
            await round.SimulateOffersAsync(false);
            Check(!round.QuickPreview.IsEnabled,"stale wake cannot be previewed");
            click(round.QuickClear);
            await Press(round.Tasks);
            Check(panel.Goal.Text=="核对回执","quick commands never overwrite existing panel");
            Check(!round.Active && round.Feed.Items.Count==7,"unplanned delivery");
            Check(panel.Visibility==Visibility.Visible,"panel open before disconnect");
            round.Disconnect("模拟断连");
            Check(panel.Visibility==Visibility.Collapsed && round.Back.IsEnabled,"panel released navigation on disconnect");
            click(round.Back);
            await wait(()=>!win.Chat.Busy && win.Chat.Visibility==Visibility.Visible);
        }
        finally {await win.StopAsync();}
    }
}

// Test-only helper for transient in-flight UI. Native agents stay offline.
public partial class RoundView
{
    internal async Task CheckInboxAsync()
    {
        var summaries=RecentTable.Read(await client!.SendAsync(new {op="round.recent"}),client.DataDirectory);
        var desk=summaries.Single(s=>s.Peer==peer);
        var inbox=new DeskInbox(summaries);
        var panel=(FrameworkElement)inbox.Content;
        panel.Measure(new Size(640,520));
        panel.Arrange(new Rect(0,0,640,520));
        panel.UpdateLayout();
        if(inbox.Items.Items.Count!=1 || desk.Issues.Length!=2 || !desk.Urgent)
            throw new IOException("Missing execution issues on global desk");
        var background=desk with {
            Peer="background-desk",Title="另一张圆桌",Status="排队中",Issues=[new("waiting","等原会话空闲")]
        };
        inbox.UpdateTables([desk,background]);
        if(inbox.Items.Items.Count!=2 || !background.Running || background.Urgent)
            throw new IOException("Waiting desk should be in progress, not an unresolved receipt");
        inbox.UpdateTables([desk,background with { Issues=[new("approval","待审批",1)] }]);
        var firstGroup=(IGrouping<string,DeskInbox.Target>)inbox.Items.Items[0];
        if(firstGroup.Key!="等我处理" || firstGroup.Single().Peer!=background.Peer ||
           firstGroup.Single().Issue.Number!=1 || firstGroup.Single().Title!=background.Title)
            throw new IOException("Background approval not attached to its own desk");
        var hidden=background with {Background=true,Title="短会",Status="讨论中",Issues=[]};
        var manual=desk with {Title=hidden.Title,Issues=[]};
        var rows=new[]{hidden,manual}.Select(t=>new {
            t.Peer,t.Title,t.Count,t.Updated,t.Snippet,t.Status,t.Issues,t.PostCount,t.Mode,t.Background
        });
        var overview=RecentTable.Read(JsonSerializer.SerializeToElement(rows,new JsonSerializerOptions {
            PropertyNamingPolicy=JsonNamingPolicy.CamelCase
        }),client.DataDirectory);
        if(RecentTable.Messages(overview).Single().Peer!=manual.Peer || !overview.Single(t=>t.Background).Running)
            throw new IOException("Internal consultations must stay out of messages without dropping the close guard");
        inbox.UpdateTables(overview);
        if(inbox.Items.Items.Count!=0) throw new IOException("An active private meeting appeared in the workbench");
        var pendingMeeting=hidden with {Status="待核对",Issues=[new("receipt","发言回执待核对")]};
        inbox.UpdateTables([manual,pendingMeeting]);
        var receiptGroup=(IGrouping<string,DeskInbox.Target>)inbox.Items.Items[0];
        if(receiptGroup.Key!="需要核对" || receiptGroup.Single().Peer!=hidden.Peer ||
           RecentTable.Messages([manual,pendingMeeting]).Single().Peer!=manual.Peer)
            throw new IOException("Only the workbench should locate the background receipt");
        inbox.UpdateTables(summaries);
        var latest=desk.Issues.Last();
        if(latest.Kind!="execution" || latest.Number!=executions.Last().InputNumber)
            throw new IOException("Wrong receipt in workbench");
        await LocateAsync(desk.Peer,latest);
        inbox.Close();
    }
    internal async Task CheckNavigationAsync(Action layout)
    {
        var data=await client!.SendAsync(new {op="round.members.list",peer});
        var catalog=data.Deserialize<MemberWindow.Catalog>(options)!;
        var member=new MemberWindow(client,peer,deskTitle,items,chosen,localLabels,catalog,chosen[0].Key,HasMemberDraft);
        if(member.DirectPanel.IsExpanded || !member.ConsultCommand.IsReadOnly ||
            !member.ConsultCommand.Text.EndsWith("--consult list") || !member.DirectHint.Text.Contains("身份牌") && !member.DirectHint.Text.Contains("正式联系人"))
            throw new IOException("Missing contact-only short message help");
        member.DirectPanel.IsExpanded=true;
        var panel=(FrameworkElement)member.Content;
        panel.Measure(new Size(880,640));
        panel.Arrange(new Rect(0,0,880,640));
        panel.UpdateLayout();
        if(member.Rows.SelectedItem==null || !member.IdentityDetails.Text.Contains(chosen[0].Id) || member.Changed)
            throw new IOException("Failed to resolve a seat in contacts. "+member.Notice.Text);
        member.Scope.SelectedIndex=1;
        if(member.Rows.Items.Count!=chosen.Count) throw new IOException("Roster filter exposed another session");
        member.Close();
        if(PinnedTopic.Visibility!=Visibility.Visible || !PinnedTopic.Text.Contains("请提案"))
            throw new IOException("Missing topic in message stream");
        FindText.Text="公开建议";
        // A later private instruction can also quote the public suggestion.
        var matches=Feed.Items.Cast<Post>().Where(p=>!p.Withdrawn && p.Text.Contains("公开建议")).Reverse().ToArray();
        if(!matches.Any(p=>p.Number==2)) throw new IOException("Missing public fixture");
        for(int i=0;i<matches.Length;i++) {
            FindNext(this,new RoutedEventArgs());
            if(FindCount.Text!=$"{i+1} / {matches.Length}" || !Status.Text.Contains("#"+matches[i].Number))
                throw new IOException("Desk search missed a public reply. "+FindCount.Text+" "+Status.Text);
        }
        FindText.Clear();
        CorrectClicked(new Button {Tag=1},new RoutedEventArgs());
        if(!Draft.Text.StartsWith("更正 #1") || !quotes.SequenceEqual([1]) || Active || Review.Visibility==Visibility.Visible)
            throw new IOException("Correction did not create a private, linked draft");
        Draft.Clear();
        ClearQuoteClicked(this,new RoutedEventArgs());
        var state=await Request(new {op="round.status"});
        if(bulletin==null || bulletin.Members.Items.Count!=chosen.Count || bulletin.Decisions.Items.Count!=0)
            throw new IOException("Desk bulletin did not reflect the live roster");
        var publicRow=Feed.Items.Cast<Post>().First(p=>p.Number==2);
        var privateRow=Feed.Items.Cast<Post>().First(p=>p.Private);
        BookmarkClicked(new Button {DataContext=privateRow},new RoutedEventArgs());
        BookmarkClicked(new Button {DataContext=publicRow},new RoutedEventArgs());
        if(bulletin.Bookmarks.Items.Count!=1 || bulletin.Bookmarks.Items[0] is not RoundBulletinPanel.Entry mark ||
            mark.Number!=2 || quotes.Count!=0 || Draft.Text!="" || Review.Visibility==Visibility.Visible)
            throw new IOException("Only a public message can be bookmarked, without adding it to the next send");
        UseBulletinRow(mark with { Table="other" },true);
        if(bulletin.Bookmarks.Items.Count!=1) throw new IOException("A stale action changed another desk's bookmarks");
        QuoteFromBulletin(null);
        QuoteFromBulletin(null);
        if(!quotes.SequenceEqual([2]) || Active || Draft.Text!="")
            throw new IOException("Quoting bookmarks must be explicit and idempotent");
        ClearQuoteClicked(this,new RoutedEventArgs());
        UseBulletinRow(mark,true);
        if(bulletin.Bookmarks.Items.Count!=0) throw new IOException("Bookmark removal failed");
        CheckQueuedTurns(state);
        Render(state with { Card=new("offline","decision",2,[new("哪种？",false,[new("甲",true),new("乙",false)])],null) },true);
        Buttons();
        layout();
        if(DiscussionCard.Visibility!=Visibility.Visible || !DiscussionCard.IsEnabled || TopicMode.IsEnabled || Preview.IsEnabled)
            throw new IOException("Card must pause the table pending an explicit answer");
        if(activeCardHost?.Content is not Expander {IsExpanded:true,Content:StackPanel card}) {
            var row=Feed.ItemContainerGenerator.ContainerFromIndex(1) as ContentPresenter;
            throw new IOException($"The decision form was not mounted on the public question. "+
                $"Row {row?.GetType().Name}, template {row?.ContentTemplate==Feed.ItemTemplate}, "+
                $"container {Feed.ItemContainerGenerator.Status}, form {activeCardHost?.Content?.GetType().Name}.");
        }
        var answers=(StackPanel)card.Children[0];
        if(answers.Children.OfType<RadioButton>().Count()!=2 ||
           answers.Children.OfType<RadioButton>().Any(b=>b.IsChecked==true))
            throw new IOException("An unconfirmed recommendation must not be preselected");
        answers.Children.OfType<TextBox>().Single().Text="尚未提交";
        Render(state,true);
        Buttons();
        layout();
        if(activeCardHost!=null || bulletin.Decisions.Items.Count!=0 || Active)
            throw new IOException("Dismissing an old question must not publish a decision");
    }
    private void CheckQueuedTurns(State state)
    {
        var row=new WaitItem("wait-1",chosen[0].Key,chosen[0].Label!,"模拟等待","discussion",2);
        var queued=state with { Active=true,AnyActive=true,Waiting=[row],Phase=row.Phase };
        var input=state.Posts.First(p=>p.Author=="user") with { QueueId=row.Id,Number=state.Posts.Length+1 };
        Draft.Text="排队中保留这条议题";
        composerDraft.TopicQueueId=row.Id;
        FlushComposer();
        Render(queued,true);
        Buttons();
        if(!Active || !AnyActive || !DeskList.IsEnabled || !Back.IsEnabled || QueueStrip.Visibility!=Visibility.Visible ||
           QueueList.Items.Count!=1 || Stop.Visibility==Visibility.Visible || !Draft.IsReadOnly || !Draft.Text.Contains("保留"))
            throw new IOException("Queued topic did not retain a guarded draft or allow navigation");
        if(bulletin?.Members.Items[0] is not RoundBulletinPanel.Entry {Detail:"排队第 2 位"})
            throw new IOException("Bulletin failed to show a real queue position");
        Render(state with { Peer="some-other-desk",Posts=[..state.Posts,input] },true);
        if(waiting.Length!=1 || !Draft.Text.Contains("保留"))
            throw new IOException("A background desk altered the foreground draft");
        preserveAgenda=true;
        Render(state with { AnyActive=true },true);
        Buttons();
        if(Active || !AnyActive || QueueStrip.Visibility==Visibility.Visible || Draft.IsReadOnly || !Draft.Text.Contains("保留"))
            throw new IOException("Cancelling local wait lost the draft or stopped another desk");
        composerDraft.TopicQueueId=row.Id;
        Render(queued,true);
        Render(queued with { Waiting=[],Posts=[..state.Posts,input] },true);
        if(Draft.Text!="" || composerDraft.TopicQueueId!=null) throw new IOException("Matched queue did not clear its own draft");
        var batch=Guid.NewGuid().ToString("N");
        var newer=Guid.NewGuid().ToString("N");
        composerDraft.Parts.Add(new(batch,"已排队"));
        composerDraft.Parts.Add(new(newer,"稍后再发"));
        Render(queued with { Mode="chat",Waiting=[row with {ChatIds=[batch]}] },true);
        if(!Queued(batch) || Unsent().Single().Id!=newer) throw new IOException("Wait items escaped chat draft protection");
        Render(queued with { Mode="chat",Waiting=[],Posts=[..state.Posts,input with {ChatIds=[batch]}] },true);
        if(composerDraft.Parts.Single().Id!=newer) throw new IOException("Receipt consumed a newer draft");
        composerDraft.Parts.Clear();
        draftDirty=true;
        FlushComposer();
        Render(queued with { Mode="execute",Waiting=[row with {Kind="task"}] },true);
        Buttons();
        ActivateQuickOrders();
        if(!Parallel || !QuickInput.IsEnabled || !DeskList.IsEnabled) throw new IOException("Queued task blocked unrelated work");
        QuickInput.Text="@1 原任务";
        var clear=KeepQuickDraft();
        QuickInput.Text="@2 新任务";
        clear();
        if(!QuickInput.Text.Contains("新任务")) throw new IOException("Late receipt cleared newer work");
        QuickInput.Clear();
        preserveAgenda=true;
        Render(state,true);
        Buttons();
    }
    internal async Task SimulateOffersAsync(bool available=true,bool clearPlans=false)
    {
        var state=await Request(new {op="round.status"});
        var a=chosen[0].Key;
        Render(state with {
            Plans=clearPlans?[]:state.Plans,
            Wakes=available?[new("wake-1",a,chosen[0].Label!,"交付已到","只读","核对",@"X:\test","strict")]:[]
        },true);
        Buttons();
    }
    internal void CheckLiveBoard(string id,Action layout)
    {
        var live=executions.Single(e=>e.Id==id);
        TaskList.SelectedItem=taskRows.Single(row=>row.Number==live.InputNumber);
        layout();
        if(!BoardExpanded || SelectedOrderTarget!=live || SelectedOrderNumber!=live.InputNumber ||
           ReviewPending.Visibility!=Visibility.Visible || BoardStop.Tag as string!=id || !BoardStop.IsEnabled)
            throw new IOException("Board did not keep task identity and pending approvals");
        ExpandBoard(false);
        layout();
        if(SelectedOrderTarget!=live || ReviewPending.Visibility!=Visibility.Visible ||
           !Approvals.Caption!.Contains("待审批 2")) throw new IOException("Layout change dismissed approvals or lost selected task");
        ClearBoardClicked(this,new RoutedEventArgs());
    }
    internal async Task CheckBoardAsync(Action layout,MainWindow? preview)
    {
        var state=await Request(new {op="round.status",peer});
        var task=state.Posts.Single(p=>p.Kind=="task");
        var count=state.Posts.Length;
        var target=new DirectiveTarget(chosen[1].Key,chosen[1].Label!,"offline",task.Number,"待送达","等待工具事件");
        var card=new Directive("example","只核对版本",count,task.Time,[target]);
        const string warning="有命令未启动。反重力准备沙箱时被拒绝访问。";
        var annotated=state with {Directives=[card],Posts=state.Posts.Select(p=>
            p.ReplyTo==task.Number && p.Private?p with {CommandNotice=warning}:p).ToArray()};
        Render(annotated,true);
        Buttons();
        ActivateQuickOrders();
        var scope=QuickScope.Text;
        QuickInput.Text="@2 保留任务草稿";
        layout();
        if(Grid.GetColumn(Scroll)!=1 || Grid.GetColumn(SeatsFrame)!=2 || TaskList.Items.Count!=1 ||
           TaskList.ActualHeight<=0 || !SwapBoard.IsEnabled || DispatchToggle.Content.ToString()!="全部暂停")
            throw new IOException("Execution must open with conversation in the middle and a visible task rail");
        TaskList.SelectedIndex=0;
        layout();
        if(taskRows.Single().Status!="已回复 · 命令提示" || !taskRows.Single().Attention ||
           !TaskDetailRows.Items.Cast<Fact>().Any(f=>f.Label=="命令提示" && f.Text==warning) ||
           Feed.Items.Cast<Post>().Count(p=>p.CommandNoticeVisibility==Visibility.Visible && p.CommandNotice==warning &&
               p.Text=="**私有回报** 🎉")!=1)
            throw new IOException("A launch notice must stay with the original private reply");
        if(preview!=null) {
            DesktopSmoke.Capture(preview,"board-compact.png",900,620);
            DesktopSmoke.Capture(preview,"board-wide.png",1300,820);
            layout();
        }
        if(!BoardExpanded || Grid.GetColumn(Scroll)!=2 || Grid.GetColumn(SeatsFrame)!=1 ||
           Grid.GetColumn(ComposerFrame)!=2 || Grid.GetColumn(QuickDrawer)!=2 || Grid.GetColumn(ConversationHeader)!=2 ||
           SelectedOrderNumber!=task.Number || SelectedOrderTarget!=null || TaskDetailScroll.ActualHeight<=0 ||
           QuickInput.ActualWidth<260 || SettingsColumn.ActualWidth<339 || QuickInput.Text!="@2 保留任务草稿" ||
           !TaskDetailRows.Items.Cast<Fact>().Any(f=>f.Text.Contains("私有回报")) || BoardDirectives.Items.Count!=1)
            throw new IOException($"Expanded task board lost details or composer at {Body.ActualWidth} x {Body.ActualHeight}.");
        Render(annotated with {DispatchPaused=true,Directives=[card with {Targets=[target with{Status="已响应"}]}]},false);
        Buttons();
        layout();
        if(Feed.Items.Count!=count || ((Post)Feed.Items[count-1]).Commands.Single().Targets[0].Status!="已响应" ||
           ((Directive)BoardDirectives.Items[0]).Targets[0].Status!="已响应" || SelectedOrderNumber!=task.Number ||
           DispatchToggle.Content.ToString()!="恢复派发" || BoardPauseNote.Visibility!=Visibility.Visible)
            throw new IOException("Directive status lost or counted as a post while dispatch paused");
        ExpandBoard(false);
        layout();
        if(Grid.GetColumn(Scroll)!=1 || Grid.GetColumn(ComposerFrame)!=1 || SelectedOrderNumber!=task.Number ||
           QuickInput.Text!="@2 保留任务草稿" || QuickScope.Text!=scope)
            throw new IOException("Returning to conversation changed selection or task authorization");
        ClearBoardClicked(this,new RoutedEventArgs());
        QuickInput.Clear();
        Render(state,true);
        Buttons();
        ActivateQuickOrders();
    }
    internal Task SimulateActiveAsync(params string[] ids)=>SimulateActiveAsync(false,ids);
    internal Task SimulateReviewAsync(params string[] ids)=>SimulateActiveAsync(true,ids);
    private async Task SimulateActiveAsync(bool reviewing,string[] ids)
    {
        // Drain the final notification from a real local edit before applying
        // the synthetic running state. The wire never receives that state.
        await Dispatcher.InvokeAsync(()=>{},System.Windows.Threading.DispatcherPriority.ContextIdle);
        using var limit=new CancellationTokenSource(TimeSpan.FromSeconds(5));
        while(Busy) await Task.Delay(15,limit.Token);
        var state=await Request(new {op="round.status"});
        var rows=state.Executions!.Select(x=>ids.Contains(x.Id)?
            x with {Active=true,Phase="模拟等待",Reminder=new(x.Id,"仅提醒 "+x.Id),CanSteer=true}:x).ToArray();
        var approvals=reviewing?rows.Select(row=>{
            var seat=chosen.Single(s=>s.Key==row.Key);
            return new ApprovalPanel.Card("review-"+row.Id,row.Id,row.InputNumber,row.Label,seat.Harness,
                seat.Id,"Bash","模拟操作 "+row.Id,seat.Cwd!,DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()+60000);
        }).ToArray():[];
        Render(state with {Executions=rows,Active=ids.Length>0,Approvals=approvals},true);
        if(WorkOpen) WorkPanel.RefreshExecutions(await ReadWorkAsync(),rows);
        Buttons();
    }
}
