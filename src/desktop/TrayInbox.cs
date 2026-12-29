namespace YuanTable;

// Workbench rows stay authoritative. This in-memory queue only remembers
// active transitions: no alerts are persisted, and a fresh snapshot never
// reissues a prior approval, question, or conversation turn.
internal sealed class TrayInbox
{
    private HashSet<(string,DeskIssue)>? previous;
    private HashSet<(string,DeskIssue)> available=[];
    private readonly List<DeskInbox.Target> pending=[];
    internal DeskInbox.Target? Current {get;private set;}
    internal int Count {get;private set;}
    internal bool IsLive(DeskInbox.Target target)=>available.Contains((target.Peer,target.Issue));

    internal void Reset()
    {
        previous=null;
        available.Clear();
        pending.Clear();
        Current=null;
        Count=0;
    }

    internal void Update(RecentTable[] rows,bool enabled=true)
    {
        var targets=DeskInbox.Targets(rows).Where(t=>t.Issue.Alert!=null).ToArray();
        var muted=rows.Where(r=>r.Prefs.Muted).Select(r=>r.Peer).ToHashSet();
        Count=targets.Length;
        available=targets.Where(t=>enabled && !muted.Contains(t.Peer)).Select(t=>(t.Peer,t.Issue)).ToHashSet();
        pending.RemoveAll(t=>!IsLive(t));
        if(previous!=null) {
            foreach(var target in targets)
                if(IsLive(target) && !previous.Contains((target.Peer,target.Issue)))
                    pending.Add(target);
        }
        previous=targets.Select(t=>(t.Peer,t.Issue)).ToHashSet();
    }

    internal DeskInbox.Target? Begin()
    {
        if(Current!=null || pending.Count==0) return null;
        // An approval may expire while ordinary decisions can wait.
        int index=pending.FindIndex(t=>t.Issue.Kind=="approval");
        if(index<0) index=0;
        Current=pending[index];
        pending.RemoveAt(index);
        return Current;
    }

    internal DeskInbox.Target? End()
    {
        var target=Current;
        Current=null;
        return target;
    }

    internal static DeskInbox.Target[] ExitRows(RecentTable[] tables)
    {
        var result=DeskInbox.Targets(tables).ToList();
        foreach(var t in tables) {
            if(t.Coordinating && !t.Issues.Any(i=>i.Kind is "cooperation" or "approval" or "running" or "waiting"))
                result.Add(new(t.Peer,t.Title,new("running","自主协调中")));
            else if(t.Running && t.Issues.Length==0)
                result.Add(new(t.Peer,t.Background?"后台短会":t.Title,new("running",t.Status)));
        }
        return result.ToArray();
    }
}
