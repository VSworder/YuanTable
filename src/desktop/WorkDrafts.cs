using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using System.Windows;
using System.Windows.Threading;

namespace YuanTable;

// Whitelist only the editable fields. Nothing here can restore a previous
// delivery route, material selection, edit grant, approval or preview token.
internal sealed record WorkFormText(string Section,string Goal,string Scope,string Acceptance,string Limit)
{
    public bool Valid=>Section is "requests" or "task" or "board" && Goal!=null && Scope!=null &&
        Acceptance!=null && Limit!=null;
}

public partial class RoundWorkPanel
{
    internal WorkFormText[] ExportForms(string table)
    {
        if(peer==table) CaptureForm();
        return drafts.Where(x=>x.Key.Peer==table && x.Key.Tab is "task" or "board" or "requests")
            .Select(x=>new WorkFormText(x.Key.Tab,x.Value.Goal,x.Key.Tab=="board"?"":x.Value.Scope,
                x.Key.Tab=="board"?"":x.Value.Acceptance,x.Key.Tab=="requests"?x.Value.Limit:"6"))
            .Where(x=>x.Goal.Length+x.Scope.Length+x.Acceptance.Length>0)
            .OrderBy(x=>x.Section,StringComparer.Ordinal).ToArray();
    }

    internal void ImportForms(string table,IEnumerable<WorkFormText> forms)
    {
        foreach(var f in forms)
            drafts[(table,f.Section)]=new(null,null,f.Goal,f.Scope,f.Acceptance,f.Limit,[],0,"");
    }
}

public partial class RoundView
{
    private sealed record TextPad(string Text,string Target,string? Batch,int? Task);
    private sealed record QuickPad(string Text,string Scope,string Acceptance,string Target,bool Targeted);
    private sealed record QueueMark(string Serial,string Input);
    private sealed record WorkPad(int Version,TextPad? Chat,TextPad? Directive,QuickPad? Order,WorkFormText[] Forms,
        QueueMark? QueuedOrder=null,QueueMark? QueuedForm=null);
    private sealed class DeskPad(string path)
    {
        public string Path {get;}=path;
        public bool Broken,Loaded;
        public string? Fingerprint;
        public QueueMark? Order,Form;
    }
    private readonly DispatcherTimer workSave=new(){Interval=TimeSpan.FromMilliseconds(280)};
    private readonly Dictionary<string,DeskPad> pads=[];
    private readonly HashSet<string> recoveredQuick=[],workDraftErrors=[];
    private string? currentPad;
    private static string Fingerprint(object item)=>Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(item)));
    private string PadPath(string desk)=>Path.ChangeExtension(ComposerPath(desk),"work.json");
    private bool HasStoredWorkDraft(string table)
    {
        if(table==peer) FlushWorkDrafts();
        return workDraftErrors.Contains(table) || client!=null && File.Exists(PadPath(table));
    }

    private void InitWorkDrafts()
    {
        workSave.Tick+=(_,_)=>FlushWorkDrafts();
        foreach(var input in new[]{QuickInput,QuickScope,QuickAcceptance,channelText,
                WorkPanel.Goal,WorkPanel.Scope,WorkPanel.Acceptance,WorkPanel.Limit})
            input.TextChanged+=(_,_)=>{if(!loadingChannel && !quickLoading) ScheduleWorkDraft();};
    }
    private void ScheduleWorkDraft()
    {
        if(client==null || currentPad==null || currentPad!=peer) return;
        workSave.Stop();
        workSave.Start();
    }

    private void WorkNotice(string value)
    {
        WorkDraftNotice.Text=value;
        WorkDraftNotice.Visibility=Shown(value!="");
    }

    private void RestoreWorkDrafts(State state)
    {
        if(peer==null || client==null || currentPad==peer) return;
        currentPad=peer;
        WorkNotice("");
        if(pads.ContainsKey(peer)) {
            if(workDraftErrors.Contains(peer)) WorkNotice("本桌执行草稿未能保存在本机，请先核对输入。");
            return;
        }
        var desk=pads[peer]=new(PadPath(peer));
        if(!File.Exists(desk.Path)) return;
        try {
            var saved=JsonSerializer.Deserialize<WorkPad>(File.ReadAllBytes(desk.Path));
            if(saved==null || saved.Version!=1 || saved.Forms==null ||
               saved.Forms.Any(f=>f==null || !f.Valid) || saved.Forms.DistinctBy(f=>f.Section).Count()!=saved.Forms.Length ||
               saved.Chat is {Text:null} || saved.Directive is {Text:null} ||
               saved.Order is {} o && (o.Text==null || o.Scope==null || o.Acceptance==null))
                throw new InvalidDataException("格式无效。");
            desk.Fingerprint=Fingerprint(saved);
            bool Delivered(QueueMark? mark)=>mark!=null && state.Posts.Any(p=>p.Author=="user" &&
                p.QueueId!=null && Fingerprint(p.QueueId)==mark.Serial);
            string[] Recipients(string text,string target)
            {
                var keys=Address(text,chosen).Keys;
                return Fingerprint(keys)==target?keys:[""];
            }
            if(saved.Chat is {} chat && (chat.Batch==null || !state.Posts.Any(p=>p.Author=="user" &&
                p.BatchId!=null && Fingerprint(p.BatchId)==chat.Batch && !p.Withdrawn)))
                channelDrafts[(peer,Channel.Chat)]=new(){Text=chat.Text,Keys=Recipients(chat.Text,chat.Target)};
            if(saved.Directive is {} directive)
                channelDrafts[(peer,Channel.Directive)]=new(){Text=directive.Text,
                    Keys=Recipients(directive.Text,directive.Target),Number=directive.Task};
            if(saved.Order is {} order && !Delivered(saved.QueuedOrder)) {
                var keys=Recipients(order.Text,order.Target);
                if(order.Targeted || keys.Contains("")) recoveredQuick.Add(peer);
                quickDrafts[(peer,"")]=new(order.Text,keys,null,order.Scope,order.Acceptance,0,"",[]);
            }
            WorkPanel.ImportForms(peer,saved.Forms.Where(f=>f.Section!="task" || !Delivered(saved.QueuedForm)));
            desk.Loaded=true;
            ScheduleWorkDraft();
            WorkNotice("已恢复未发文字，请重新核对收件人、引用和执行权限。");
        } catch(Exception ex) when(ex is IOException or InvalidDataException or UnauthorizedAccessException or JsonException) {
            desk.Broken=true;
            WorkNotice("执行草稿读取失败，保留原文件。新草稿仅在本次打开期间有效。"+ex.Message);
        }
    }

    private QuickPad? ReadQuickPad(string table)
    {
        if(!quickDrafts.TryGetValue((table,""),out var order) ||
           order.Text.Length==0 && order.Scope==DefaultScope && order.Acceptance==DefaultAcceptance) return null;
        return new(order.Text,order.Scope,order.Acceptance,Fingerprint(order.Keys),order.JobId!=null || recoveredQuick.Contains(table));
    }

    private void TrackQueuedDraft(string id,bool quick)
    {
        if(peer==null || !pads.TryGetValue(peer,out var pad)) return;
        if(quick) {
            if(!QuickLocked && ReadQuickPad(peer) is {} order)
                pad.Order=new(Fingerprint(id),Fingerprint(order));
        } else if(WorkPanel.ExportForms(peer).FirstOrDefault(f=>f.Section=="task") is {} form)
            pad.Form=new(Fingerprint(id),Fingerprint(form));
    }

    internal void FlushWorkDrafts()
    {
        workSave.Stop();
        if(peer==null || currentPad!=peer || !pads.TryGetValue(peer,out var desk)) return;
        RememberQuick();
        TextPad? ReadChannel(Channel kind)
        {
            if(!channelDrafts.TryGetValue((peer,kind),out var d) || d.Text.Length==0) return null;
            return new(d.Text,Fingerprint(d.Keys),d.Batch==null?null:Fingerprint(d.Batch),d.Number);
        }
        var chat=ReadChannel(Channel.Chat);
        var directive=ReadChannel(Channel.Directive);
        var quick=ReadQuickPad(peer);
        var forms=WorkPanel.ExportForms(peer);
        if(desk.Order!=null && (quick==null || desk.Order.Input!=Fingerprint(quick))) desk.Order=null;
        if(desk.Form!=null && !forms.Any(f=>f.Section=="task" && desk.Form.Input==Fingerprint(f))) desk.Form=null;
        var value=new WorkPad(1,chat,directive,quick,forms,desk.Order,desk.Form);
        string? mark=chat==null && directive==null && quick==null && forms.Length==0?null:Fingerprint(value);
        if(desk.Broken) {
            if(mark!=null) workDraftErrors.Add(peer);
            else workDraftErrors.Remove(peer);
            return;
        }
        if(mark==desk.Fingerprint && !workDraftErrors.Contains(peer)) return;
        try {
            if(mark==null) File.Delete(desk.Path);
            else DeskPreferences.WriteJson(desk.Path,value);
            desk.Fingerprint=mark;
            if(workDraftErrors.Remove(peer) || mark==null && desk.Loaded) WorkNotice("");
        } catch(Exception ex) when(ex is IOException or UnauthorizedAccessException or JsonException) {
            workDraftErrors.Add(peer);
            WorkNotice("本桌执行草稿未能保存。"+ex.Message);
        }
    }
}
