using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;

namespace YuanTable;

// Only live, local snapshots reach this panel. Never store the command in a
// draft, build a decision from display text, or advance to another request.
public partial class ApprovalPanel : UserControl
{
    internal record Card(string Id,string MessageId,int InputNumber,string Label,string Harness,
        string SessionId,string Tool,string? Command,string Cwd,long ExpiresAt,string? Reason=null,string? TargetRepo=null,
        bool Escalated=false,bool NativeOnly=false,bool CanLocate=false,string? FilePath=null,string? Ticket=null)
    {
        public string Title=>$"#{InputNumber}　{Label}";
        public string Caption=>(MayDecide?Tool:"原窗口　·　"+(FileAction??"权限请求"))+$"　·　{Id[..Math.Min(8,Id.Length)]}";
        internal string? FileAction=>Tool switch {
            "read_file" or "view_file"=>"读取文件",
            "write_file"=>"写入文件",
            "edit_file"=>"修改文件",
            _=>null
        };
        internal bool MayLocate=>NativeOnly && CanLocate && Harness=="agy";
        // A missing nativeOnly field must never promote a file or unrecognized tool to a command.
        internal bool MayDecide=>!NativeOnly && !CanLocate && FilePath==null && !string.IsNullOrWhiteSpace(Command) &&
            (Harness=="codex" && Tool=="Bash" || Harness=="agy" && Tool=="run_command");
        public override string ToString()=>Title;
    }
    // Kept distinct on the wire so locating a window can never carry a choice.
    internal sealed record LocateRequest(string peer,string messageId,string approvalId)
    {
        public string op=>"round.approvalLocate";
        public bool confirmed=>true;
    }
    internal event Action? Closed;
    internal event Action? Changed;
    internal event Action<object>? Decided;
    internal bool IsOpen=>Visibility==Visibility.Visible;
    private string? peer;
    private string? tableTitle;
    private Card[] cards=[];
    private Card? selected;
    private bool refreshing;
    private readonly HashSet<string> consumed=new();
    private static long Now=>DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    internal string? Caption=>cards.Length==0?null:
        $"待审批 {cards.Length}　·　{cards[0].Title}{(cards.Length>1?" 等":"")}　　 查看并处理 ›";

    public ApprovalPanel()=>InitializeComponent();

    internal void Update(string? table,Card[] snapshot,string? title=null)
    {
        tableTitle=title;
        if(peer!=table) {
            ClosePanel();
            consumed.Clear();
            peer=table;
        }
        var now=Now;
        var next=snapshot.Where(c=>c.ExpiresAt>now && !consumed.Contains(c.Id)).ToArray();
        if(!next.SequenceEqual(cards)) {
            cards=next;
            if(IsOpen) FillQueue();
            Changed?.Invoke();
        }
        if(selected!=null) Remaining.Text=$"剩余 {(selected.ExpiresAt-now+999)/1000} 秒";
    }
    internal void Tick()
    {
        if(cards.Length>0) Update(peer,cards,tableTitle);
    }
    internal void Open(int? inputNumber=null,string? ticket=null)
    {
        Tick();
        if(cards.Length==0 || peer==null || IsOpen) return;
        int index=inputNumber is int number?Array.FindIndex(cards,c=>c.InputNumber==number &&
            (ticket==null || ticket==c.Ticket)):0;
        if(index<0) return;
        Visibility=Visibility.Visible;
        FillQueue();
        Queue.SelectedIndex=index;
        Back.Focus();
    }
    private void FillQueue()
    {
        // An update in another seat must not reset the visible command,
        // focus or scroll position. Compare the entire immutable snapshot.
        var saved=selected;
        refreshing=true;
        try {
            Queue.ItemsSource=cards;
            Queue.SelectedItem=cards.FirstOrDefault(c=>c==saved);
        } finally {refreshing=false;}
        Heading.Text=$"圆桌审批　·　{cards.Length} 条待处理"+(tableTitle==null?"":"　·　"+tableTitle);
        Heading.ToolTip=Heading.Text;
        if(saved!=null && Queue.SelectedItem==null)
            ClearCard("原审批已变化或过期，未提交决定。请重新选择，必要时回原窗口核对。");
    }
    private void ClearCard(string text)
    {
        selected=null;
        ContentArea.Visibility=Visibility.Collapsed;
        EscalationNotice.Visibility=Visibility.Collapsed;
        Identity.Text=Session.Text=Directory.Text=Repo.Text=Operation.Text=Command.Text=Reason.Text=Remaining.Text="";
        ShowActions(null);
        Notice.Text=text;
    }
    private void ShowActions(Card? card)
    {
        Allow.IsEnabled=Deny.IsEnabled=card?.MayDecide==true;
        Allow.Visibility=Deny.Visibility=card?.MayDecide==true?Visibility.Visible:Visibility.Collapsed;
        Locate.IsEnabled=card?.MayLocate==true;
        Locate.Visibility=card?.MayLocate==true?Visibility.Visible:Visibility.Collapsed;
    }
    private void QueueChanged(object sender,SelectionChangedEventArgs e)
    {
        if(refreshing || !IsOpen) return;
        if(Queue.SelectedItem is not Card card || !cards.Contains(card) || card.ExpiresAt<=Now) {
            ClearCard("请选择一条仍有效的审批。");
            return;
        }
        selected=card;
        Identity.Text=card.Title+"　·　"+card.Caption;
        Session.Text=(card.Harness=="codex"?"Codex":"Antigravity App")+"　"+card.SessionId;
        Directory.Text=card.Cwd;
        Repo.Visibility=string.IsNullOrWhiteSpace(card.TargetRepo)?Visibility.Collapsed:Visibility.Visible;
        Repo.Text="目标仓库　"+card.TargetRepo;
        Operation.Text=card.FileAction is { } action?action+"　·　请在原窗口核对":
            card.MayDecide?"申请执行的命令":"请在原窗口核对";
        Command.Text=card.FileAction!=null && !string.IsNullOrWhiteSpace(card.FilePath)?card.FilePath:
            card.MayDecide || card.NativeOnly && card.Tool=="native_tool" && !string.IsNullOrWhiteSpace(card.Command)
                ?card.Command:"请查看原窗口中的权限请求。";
        ReasonSection.Visibility=string.IsNullOrWhiteSpace(card.Reason)?Visibility.Collapsed:Visibility.Visible;
        Reason.Text=card.Reason??"";
        Remaining.Text=$"剩余 {(card.ExpiresAt-Now+999)/1000} 秒";
        ContentArea.Visibility=Visibility.Visible;
        Sheet.ScrollToTop();
        EscalationNotice.Text=card.MayLocate?"申请沙箱外执行　·　请在原窗口核对":"沙箱外执行　·　仅本次命令";
        EscalationNotice.Visibility=(card.MayDecide || card.MayLocate) && card.Escalated?Visibility.Visible:Visibility.Collapsed;
        ShowActions(card);
        Notice.Text=card.MayLocate?"请在原窗口处理。定位会切换到对应的反重力会话，不会授权任何操作。":
            !card.MayDecide?"请在原窗口核对并处理，圆桌无法代为提交本次选择。":card.Harness=="agy"?
            "核对完整操作后再决定。圆桌将通过本机脚本向反重力原窗口提交本次选择。":
            "核对完整操作后再决定。仅回应本次 Codex 权限请求，执行结果以原会话为准。";
    }
    private void ActionClicked(object sender,RoutedEventArgs e)
    {
        if(!IsOpen || !IsEnabled || sender is not Button {IsEnabled:true,Visibility:Visibility.Visible} button ||
            peer==null || selected is not { } card ||
            Queue.SelectedItem as Card!=card || !cards.Contains(card)) return;
        bool locate=button==Locate;
        if(locate?!card.MayLocate:!card.MayDecide || button!=Allow && button!=Deny) return;
        if(card.ExpiresAt<=Now) {Tick();return;}
        if(!consumed.Add(card.Id)) return;
        object request=locate?new LocateRequest(peer,card.MessageId,card.Id):
            new {op="round.approvalDecide",peer,messageId=card.MessageId,approvalId=card.Id,
                choice=button==Allow?"allow":"deny",confirmed=true};
        ClearCard(locate?"正在定位原窗口，本次操作不授权。请核对原窗口。":"正在提交本次决定…");
        Tick();
        Back.Focus();
        Decided?.Invoke(request);
    }
    internal void Outcome(string text)
    {
        if(IsOpen && selected==null) Notice.Text=text;
    }
    private void ClosePanel()
    {
        if(!IsOpen) return;
        Visibility=Visibility.Collapsed;
        Queue.ItemsSource=null;
        ClearCard("");
        Closed?.Invoke();
    }
    private void BackClicked(object sender,RoutedEventArgs e)=>ClosePanel();
    private void PanelKeyDown(object sender,KeyEventArgs e)
    {
        if(e.Key!=Key.Escape || !IsEnabled) return;
        e.Handled=true;
        ClosePanel();
    }
}
