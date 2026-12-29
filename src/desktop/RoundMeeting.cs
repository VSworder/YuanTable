using System.Text;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;

namespace YuanTable;

public partial class RoundView
{
    private record ExternalMeeting(string Peer,string Token,bool Queue);
    private ExternalMeeting? externalMeeting;
    private Func<Task>? configureMeeting;
    private string? meetingToken;

    private async void ConsultSettingsClicked(object sender,RoutedEventArgs e)
    {
        if(peer==null || Active || pending || Review.IsVisible) {
            Status.Text="请先打开原桌，结束当前任务、核对回执或关闭预览。";
            return;
        }
        string desk=peer,owner=(string)((Button)sender).Tag;
        await Run(async()=>{
            var result=await client!.SendAsync(new {op="round.consult.get",peer=desk,owner});
            var version=result.GetProperty("version").GetString();
            var previous=result.TryGetProperty("policy",out var value)?value.Deserialize<ConsultationSetting>(options):null;
            var picker=new MeetingWindow(chosen,owner,false,
                previous==null?null:new MeetingScope(previous.Seats,previous.Limit,false),
                taskSettings:true){Owner=Window.GetWindow(this)};
            if(picker.ShowDialog()!=true) return;
            if(desk!=peer) throw new InvalidOperationException("本桌已切换，请重新核对。");
            var scope=picker.Selection;
            var policy=scope==null?null:new {seats=scope.Seats,limit=scope.Limit};
            await client.SendAsync(new {op="round.consult.set",peer=desk,owner,version,policy,confirmed=true});
            Status.Text=policy==null?"本席任务短会已关闭，已投递的消息无法撤回。":"已保存本桌短会，仅用于新派发的任务。";
        });
    }

    private void ClearMeetingReview()
    {
        externalMeeting=null;
        meetingToken=null;
        configureMeeting=null;
        MeetingSetup.Visibility=Visibility.Collapsed;
    }
    private async void MeetingClicked(object sender,RoutedEventArgs e)
    {
        if(Review.IsVisible && workPreview && configureMeeting is { } configure)
            await Run(configure);
    }
    private void OfferMeeting(Session seat,MeetingScope? selected,Func<MeetingScope?,Task> update)
    {
        var desk=peer;
        var original=token;
        MeetingSetup.Content=selected==null?"允许按需短会…":"修改短会范围…";
        MeetingSetup.Visibility=Visibility.Visible;
        configureMeeting=async ()=>{
            var picker=new MeetingWindow(chosen,seat.Key,false,selected){Owner=Window.GetWindow(this)};
            if(picker.ShowDialog()!=true) return;
            if(peer!=desk || token!=original || readOnly || !workPreview || dispatchPaused)
                throw new InvalidOperationException("派发范围已变，请重新核对。");
            // Changing or removing the grant always builds a fresh preview.
            // Discard the old submit button even if the seat just went busy.
            var quick=IsQuickPreview;
            CancelClicked(this,new RoutedEventArgs());
            await update(picker.Selection);
            IsQuickPreview=quick;
        };
    }

    internal static (string Text,bool Queue,int Calls) DescribeMeeting(JsonElement plan,
        IReadOnlyList<Session> seats,string owner,MeetingScope selection,bool external)
    {
        var invalid=new InvalidOperationException("短会名单、原会话或次数已变，请重新预览。");
        string[] expected=external?[..selection.Seats,owner]:selection.Seats;
        if(selection.Limit<1 || selection.Limit>selection.Seats.Length || selection.Seats.Contains(owner) ||
           selection.Seats.Distinct().Count()!=selection.Seats.Length || !seats.Any(s=>s.Key==owner) ||
           external && (!selection.Wake || selection.Limit!=selection.Seats.Length) ||
           plan.GetProperty("owner").GetString()!=owner || plan.GetProperty("limit").GetInt32()!=selection.Limit ||
           plan.GetProperty("wake").GetBoolean()!=selection.Wake) throw invalid;
        int extra=selection.Limit+(selection.Wake?1:0);
        var targets=plan.GetProperty("targets").EnumerateArray().ToArray();
        if(plan.GetProperty("extra").GetInt32()!=extra || targets.Length!=expected.Length) throw invalid;
        var lines=new StringBuilder();
        if(external) lines.AppendLine($"咨询 {selection.Limit} 席 ＋ 回传 1 次，共 {extra} 次。按下列顺序发言。");
        else {
            lines.AppendLine($"仅此任务可发起一次短会，最多邀请 {selection.Limit} 席，每席 1 次。")
                .AppendLine("发起席可自行挑选下列成员、排序并拟一条可共享的任务问题（最多 800 字），无需你再次确认。")
                .AppendLine(selection.Wake?"未查收就正常收工时，核实原会话后最多再回传 1 次，仅文字。":"发起席可在本轮取回答复，收工后不唤醒。");
        }
        lines.AppendLine(external?"另建一张短会桌，可在消息列表中查看。":"短会在后台进行，可从原任务查看。回执异常时到工作台核对。")
            .AppendLine("只分享本题和这场短会的发言。内容会保存在本机和原生会话中。")
            .AppendLine("仅要求文字意见，原生权限不变。不会自动附带原桌历史、私有任务或文件。已投递的消息无法撤回。");
        bool queue=false;
        for(int i=0;i<expected.Length;i++) {
            var target=targets[i];
            int number=target.GetProperty("number").GetInt32();
            if(number<1 || number>seats.Count) throw invalid;
            var seat=seats[number-1];
            if(seat.Problem!=null || seat.Key!=expected[i] || target.GetProperty("key").GetString()!=seat.Key ||
                target.GetProperty("label").GetString()!=seat.Label || target.GetProperty("id").GetString()!=seat.Id ||
                string.IsNullOrWhiteSpace(seat.Cwd) || target.GetProperty("cwd").GetString()!=seat.Cwd) throw invalid;
            string route=target.GetProperty("route").GetString() switch {
                "queue" when seat.Harness=="codex"=>"Codex 原进程排队，沿用原权限，材料经本机命令行传递，排队后不可撤回",
                "exec" when seat.Harness=="codex"=>"Codex 独立只读接续",
                "sidecar" when seat.Harness=="agy"=>"Antigravity App 原窗口接收，沿用原权限",
                _=>throw invalid
            };
            queue|=target.GetProperty("route").GetString()=="queue";
            var role=seat.Key==owner?"收件席":external?"咨询":"可选";
            lines.AppendLine().AppendLine($"{role}　{number:00}　{seat.Label}　·　{route}")
                .AppendLine(seat.Title).AppendLine(seat.Cwd).AppendLine(seat.Id);
            if(target.TryGetProperty("model",out var model))
                lines.AppendLine("上轮模型　"+model.GetString()+"　"+(target.TryGetProperty("effort",out var effort)?effort.GetString():""));
        }
        return (lines.ToString(),queue,extra);
    }

    private async Task<bool> PreviewExternalMeeting(string desk,string id,string text,string recipient)
    {
        var picker=new MeetingWindow(chosen,recipient,true){Owner=Window.GetWindow(this)};
        if(picker.ShowDialog()!=true || picker.Selection is not { } selected) return false;
        if(peer!=desk || pending || Active || readOnly) throw new InvalidOperationException("原桌状态已变，请重新核对。");
        var data=await client!.SendAsync(new {op="round.meeting.preview",peer=desk,helpId=id,owner=recipient,seats=selected.Seats});
        if(peer!=desk || data.GetProperty("helpId").GetString()!=id || data.GetProperty("question").GetString()!=text ||
            data.GetProperty("token").GetString() is not {Length:>0} ticket)
            throw new InvalidOperationException("会外提案已变，请重新打开会外求助。");
        var preview=DescribeMeeting(data,chosen,recipient,selected,true);
        workPreview=false;
        token=skip=null;
        ReviewTitle.Text="核对会外短会　·　"+preview.Calls+" 次";
        Details.Text=(data.TryGetProperty("cooperationNote",out var note)?note.GetString()+"\n":"")+
            "外部提议，来源身份未核实。最后一席会在自己的原会话中收到完整短会意见。\n"+
            "外部命令只能查询状态，无法读取答复。\n\n"+preview.Text+"\n【本次问题原文】\n"+text;
        ShowReview(preview.Queue?"同意原权限排队并开短会":"确认开短会",true);
        externalMeeting=new(desk,ticket,preview.Queue);
        return true;
    }
    private async Task SubmitExternalMeeting(ExternalMeeting grant)
    {
        if(peer!=grant.Peer || pending || Active || readOnly) throw new InvalidOperationException("原桌已变，请重新预览。");
        var reply=await client!.SendAsync(new {op="round.meeting.send",peer,token=grant.Token,acceptMeeting=true,acceptQueue=grant.Queue});
        string? title=reply.GetProperty("title").GetString();
        Status.Text=$"已创建「{title}」，请从消息列表打开并核对进度。";
        await RefreshShelfAsync();
    }
}
