using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace YuanTable;

public partial class RoundView
{
    internal record Execution(string Id,string Key,string Label,string Kind,string Goal,string Phase,
        bool Active,bool Stopping,Reminder? Reminder,int InputNumber,string? RequestId,
        bool CanSteer=false,string? SteerStatus=null)
    {
        public string Status=>Stopping?"停止中":Active?"执行中":"待核对";
    }
    private Execution[] executions=[];
    private RoundWorkPanel.EditRecord[] editRows=[];
    private bool Parallel=>executions.Length!=0 || sideChats.Length!=0 || waiting.Any(x=>x.IsTask || x.Kind=="chat");
    private bool inspectingExecution;
    private bool CanDismiss=>!inspectingExecution || executions.Any(x=>x.Id==skip && !x.Active) ||
        sideChats.Any(x=>x.MessageId==skip && !x.Active);

    private bool MatchesExecution(ApprovalPanel.Card card)
    {
        if(string.IsNullOrWhiteSpace(card.Id) ||
            string.IsNullOrWhiteSpace(card.Cwd) || card.Harness is not ("agy" or "codex")) return false;
        var job=executions.FirstOrDefault(x=>x.Id==card.MessageId);
        return job is {Active:true,Stopping:false} && job.InputNumber==card.InputNumber &&
            job.Label==card.Label && chosen.Any(s=>s.Key==job.Key && s.Id==card.SessionId && s.Harness==card.Harness);
    }
    private void ReviewPendingClicked(object sender,RoutedEventArgs e)
    {
        if(!ReviewPending.IsEnabled || peer==null || readOnly || !Active) return;
        Approvals.Open();
        Buttons();
    }
    private void ApprovalDecided(object command)=>_=Run(async()=>{
        bool locate=command is ApprovalPanel.LocateRequest;
        try {
            var state=await Request(command);
            Render(state,false);
            Approvals.Outcome(locate?"已请求定位，未授权任何操作。请核对原窗口。":
                "已记录这次选择。提交与执行情况请看对应席位和原窗口。");
        } catch(Exception ex) {
            Approvals.Outcome((locate?"无法确认定位结果，未授权任何操作。请核对原窗口。":
                "未核实提交结果，请回原窗口核对。")+ex.Message);
        }
    });

    private void SetExecutions(Execution[] next)
    {
        executions=next;
        ExecutionScroll.Visibility=Parallel?Visibility.Visible:Visibility.Collapsed;
        OrderScroll.Visibility=Parallel?Visibility.Collapsed:Visibility.Visible;
        if(!Parallel) {
            ExecutionSeats.ItemsSource=null;
            OrderTitle.Text="发言顺序　"+chosen.Count+" 席";
            return;
        }
        OrderTitle.Text=$"执行席位　{executions.Count(x=>x.Active)} 运行"+
            (sideChats.Length>0?$"　{sideChats.Count(x=>x.Active)} 聊天":"")+
            $"　{executions.Count(x=>!x.Active)+sideChats.Count(x=>!x.Active)} 待核对"+
            (waiting.Length>0?$"　{waiting.Length} 排队":"");
        static Visibility Show(bool yes)=>yes?Visibility.Visible:Visibility.Collapsed;
        ExecutionSeats.ItemsSource=chosen.Select((seat,i)=>{
            var job=executions.FirstOrDefault(x=>x.Key==seat.Key);
            var queued=waiting.FirstOrDefault(x=>x.Key==seat.Key);
            var chat=sideChats.FirstOrDefault(x=>x.Key==seat.Key);
            bool running=job is {Active:true,Stopping:false};
            string? number=job?.RequestId==null?null:job.RequestId+"　";
            return new {
                Id=job?.Id,Number=job?.InputNumber,HasTask=Show(job!=null),seat.Key,seat.Detail,Label=$"{i+1:00}　{seat.Label}",
                State=job?.Status??(chat!=null?chat.Active?"聊天中":"聊天待核对":
                    queued!=null?$"排队第 {queued.Position} 位":seat.Problem!=null?"缺席":"本桌空闲"),
                Color=job==null?Brushes.LightSlateGray:running?Brushes.Turquoise:Brushes.SandyBrown,
                Goal=job==null?seat.Title:$"#{job.InputNumber}　{number}{job.Goal}",
                Phase=job?.Phase??chat?.Phase??queued?.Phase,Occupied=Show(job!=null || chat!=null || queued!=null),CanStop=Show(running),
                CanRemind=Show(running && !readOnly && job!.Reminder?.Id==job.Id),
                CanInspect=Show(job is {Active:false}),CanRecover=Show(job is {Active:false} && !readOnly)
            };
        }).ToArray();
    }

    // An expired row must never fall through to a different execution, even
    // when the original desk is back to a single pending receipt.
    private bool MatchTarget(object sender,Button single,bool active,out string? messageId)
    {
        messageId=null;
        if(sender is not Button {IsEnabled:true} button || !Body.IsEnabled) return false;
        if(button==single) return !Parallel && single.Visibility==Visibility.Visible;
        if(button.Tag is not string id || !executions.Any(job=>job.Id==id && job.Active==active && !job.Stopping)) return false;
        messageId=id;
        return true;
    }
    private Reminder? CurrentReminder(string id)=>Parallel?
        executions.FirstOrDefault(e=>e.Id==id && e.Active && !e.Stopping)?.Reminder:reminder;

    // The serial API omits messageId. Explicit null would select no ticket.
    private object DeliveryCommand(string op,string? messageId)=>
        messageId==null?new {op,peer}:new {op,peer,messageId};
}
