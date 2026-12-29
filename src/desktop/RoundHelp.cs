using System.Text.Json;
using System.Windows;

namespace YuanTable;

public partial class RoundView
{
    private async void HelpClicked(object sender,RoutedEventArgs e)=>await Run(async()=>{
        if(peer==null || readOnly || pending || Active || edit!=null)
            throw new InvalidOperationException("请打开可发言的圆桌，先处理未决回执。");
        var desk=peer;
        while(true) {
            var data=await client!.SendAsync(new {op="round.help.list",peer=desk});
            var inbox=data.Deserialize<RoundHelpWindow.Inbox>(options)!;
            var dialog=new RoundHelpWindow(inbox,chosen,deskTitle,budget?.Paused!=null) {
                Owner=Window.GetWindow(this)
            };
            if(dialog.ShowDialog()!=true) return;
            if(peer!=desk) throw new InvalidOperationException("圆桌已变化，请重新核对。");
            if(dialog.OpenRequests) {
                await OpenWorkAsync("requests");
                return;
            }
            var helpId=dialog.ProposalId;
            if(dialog.Reject) {
                await client.SendAsync(new {op="round.help.reject",peer=desk,helpId});
                Status.Text="已拒绝会外求助，没有调用模型。";
                continue;
            }
            if(dialog.IsMeeting) {
                if(await PreviewExternalMeeting(desk,helpId,dialog.ProposalText,dialog.RecipientKey)) return;
                continue;
            }
            await PreviewWork(new {kind="help",helpId,to=dialog.RecipientKey});
            return;
        }
    });
}
