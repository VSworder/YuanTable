using Microsoft.Win32;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;

namespace YuanTable;

internal partial class BatchWindow : Window
{
    private record Batch(string Id,string Root,string State,string Base,string BaseBranch,string TaskBranch,
        string ReviewBranch,string? Tip,string? Candidate,string? Message,string? Instruction,
        string? PendingAction,string? Detail)
    {
        public string Phase=>State switch {
            "active"=>"协作中","review"=>"待审查","merged"=>"已合并 · 待清理","closed"=>"已清理","cancelled"=>"已取消",
            "pending"=>"待核对","archived"=>"已结束跟踪",_=>"未知状态"
        };
        public string Label=>$"{Phase}　{Id[..Math.Min(8,Id.Length)]}　{Root}";
        public string Describe()
        {
            static string Branch(string name)=>name.StartsWith("refs/heads/",StringComparison.Ordinal)?name[11..]:name;
            var text=new StringBuilder()
                .AppendLine($"仓库　{Root}").AppendLine($"批次　{Id}")
                .AppendLine($"原分支　{Branch(BaseBranch)}").AppendLine($"起点　{Base}")
                .AppendLine($"任务分支　{Branch(TaskBranch)}");
            if(Tip!=null) text.AppendLine($"任务末次提交　{Tip}");
            if(Candidate!=null) text.AppendLine($"候选分支　{Branch(ReviewBranch)}");
            if(Candidate!=null) text.AppendLine($"候选提交　{Candidate}");
            if(Message!=null) text.AppendLine($"提交说明　{Message}");
            if(State=="pending") text.AppendLine($"待核对　{Operation(PendingAction)}　{Detail}");
            text.AppendLine().Append(Instruction);
            if(State=="active") text.AppendLine().Append("仅当任务分支没有新提交时，才可手动切回原分支后取消空批次。");
            return text.ToString();
        }
    }
    private record Receipt(string Note,Batch? Batch);
    private record Plan(string Token,string Action,string Details,string? Stage=null,bool? DeleteReview=null);
    private static readonly JsonSerializerOptions options=new(){PropertyNameCaseInsensitive=true};
    private static string Operation(string? action,bool? deleteReview=null)=>action switch {
        "start"=>"创建并切换任务分支","finish"=>"生成单提交候选分支","merge"=>"合并",
        "cleanup"=>deleteReview switch {
            true=>"删除任务和候选分支",false=>"仅删除任务分支",null=>"清理临时分支"
        },
        "cancel"=>"删除空任务分支","archive"=>"仅结束跟踪",_=>"操作"
    };
    private static Visibility Show(bool visible)=>visible?Visibility.Visible:Visibility.Collapsed;

    private readonly string peer;
    private readonly Func<object,Task<JsonElement>> send;
    private Batch? Selected=>History.SelectedItem as Batch;
    private Plan? plan;
    private bool busy,stale;
    internal string? Result {get;private set;}
    internal BatchWindow(string peer,string title,string repo,Func<object,Task<JsonElement>> send)
    {
        InitializeComponent();
        this.peer=peer;
        this.send=send;
        Title="Git 批次　·　"+title;
        Repository.Text=repo;
        Loaded+=async(_,_)=>await LoadAsync();
        Closing+=(_,e)=>e.Cancel=busy;
    }

    private async Task RunAsync(Func<Task> task)
    {
        if(busy) return;
        busy=true;
        Panel.IsEnabled=false;
        try { await task(); }
        catch(Exception ex) {
            Display();
            Say(ex.Message+(stale?"　请先刷新，遇到待核对记录先核对，勿重复操作。":""));
        }
        finally {
            busy=false;
            Panel.IsEnabled=true;
        }
    }
    internal Task LoadAsync()=>RunAsync(()=>ReloadAsync(Selected?.Id,History.ItemsSource==null || stale));
    private async Task ReloadAsync(string? id,bool autoSelect=false)
    {
        stale=true;
        var items=(await send(new {op="round.batchList",peer})).Deserialize<Batch[]>(options)!;
        History.ItemsSource=items;
        Empty.Visibility=Show(items.Length==0);
        History.SelectedItem=id!=null?items.FirstOrDefault(b=>b.Id==id):autoSelect?
            items.FirstOrDefault(b=>b.State=="pending")??items.FirstOrDefault(b=>b.State is "active" or "review")??
            items.FirstOrDefault(b=>b.State=="merged"):null;
        if(Selected!=null) History.ScrollIntoView(Selected);
        if(Selected?.State!="active" || Selected?.Id!=id) Message.Clear();
        if(id!=null && Selected==null) throw new InvalidOperationException("未找到原批次，请重新核对。");
        stale=false;
        Display();
    }
    private void Say(string message)
    {
        Notice.Text=message;
        Notice.ScrollToHome();
    }
    private void Display(Plan? preview=null)
    {
        plan=preview;
        var batch=Selected;
        bool editing=preview==null,creating=batch==null,active=batch?.State=="active";
        Selector.Visibility=Show(editing);
        StartForm.Visibility=Show(editing && creating);
        FinishForm.Visibility=CancelBatch.Visibility=Show(editing && active);
        Archive.Visibility=Show(editing && batch?.State is "active" or "review" or "merged");
        Cleanup.Visibility=Show(editing && batch?.State=="review");
        Back.Visibility=Show(!editing);
        Apply.Visibility=Show(!editing && preview?.Stage!="conflict");
        Preview.Visibility=Show(editing && (creating || batch?.State is "active" or "review" or "merged" or "pending"));
        Preview.IsEnabled=CancelBatch.IsEnabled=Archive.IsEnabled=Cleanup.IsEnabled=!stale;
        if(preview!=null) {
            bool merge=preview.Action=="merge",trial=preview.Stage=="trial";
            var operation=Operation(preview.Action,preview.DeleteReview);
            Heading.Text=preview.Stage switch {
                "trial"=>"核对试合范围","confirm"=>"审查试合结果","conflict"=>"试合发现冲突",
                _=>merge?"审查合并":"核对本次操作　·　"+operation
            };
            Details.Text=preview.Details;
            Back.Content=merge?"返回批次":"返回修改";
            // Keep trial and merge consent apart even on a rapid double click.
            Apply.HorizontalAlignment=trial?HorizontalAlignment.Right:HorizontalAlignment.Left;
            Apply.Content=trial?"确认试合":"确认"+operation;
            Say(preview.Stage switch {
                "trial"=>"只生成试合结果，不改分支或工作区。试合通过后仍需你审查并确认合并。预览 15 分钟内有效。",
                "conflict"=>"未合并。请先核对冲突文件，原分支和工作区均未改动。",
                _ when merge=>"请核对目标分支和文件差异。确认后圆桌将执行本地合并，清理需另行确认。预览 15 分钟内有效，过期请重新审查。",
                _ when preview.Action=="archive"=>"仅结束圆桌对该批次的跟踪，保留批次记录。仓库文件、分支及提交不变。",
                _=>"请核对仓库、分支和影响范围。预览 2 分钟内有效。"
            });
        } else {
            Heading.Text=batch==null?"新建 Git 批次":"Git 批次　·　"+batch.Phase;
            Preview.Content=batch?.State switch {
                "active"=>"预览单提交候选","review"=>"审查合并","merged"=>"预览清理临时分支",
                "pending"=>"核对 Git 结果",_=>"预览开工"
            };
            Details.Text=batch?.Describe()??
                "1　开工前\n选择已有提交的本地仓库，确认工作树干净。确认后，本目录会切换到共享任务分支。\n\n"+
                "2　派发任务\n为每席开启协作编辑并选择同一目标仓库。各席按文件存档、交接。\n\n"+
                "3　收工后\n生成单提交候选，审查文件差异。你确认后圆桌执行本地合并，清理临时分支另行确认。";
            Say(stale?"状态待核对，请先刷新批次。":batch?.State=="review"?
                "点击「审查合并」查看差异。若已在其他 Git 工具中合并候选，可直接预览清理。":
                "仅操作本机 Git，不调用模型，不推送。");
        }
        Details.ScrollToHome();
    }
    private void BatchChanged(object sender,SelectionChangedEventArgs e)
    {
        if(busy || !IsInitialized) return;
        Message.Clear();
        Display();
    }
    private async void RefreshClicked(object sender,RoutedEventArgs e)=>await LoadAsync();
    private void NewClicked(object sender,RoutedEventArgs e)
    {
        History.SelectedIndex=-1;
        Repository.Focus();
    }
    private void BrowseClicked(object sender,RoutedEventArgs e)
    {
        try {
            var picker=new OpenFolderDialog { Title="选择目标 Git 仓库根目录",Multiselect=false };
            if(RoundWorkPanel.LocalPath(Repository.Text) && Directory.Exists(Repository.Text))
                picker.InitialDirectory=Repository.Text;
            if(picker.ShowDialog(this)==true) Repository.Text=picker.FolderName;
        } catch(Exception ex) { Say("无法选择仓库。"+ex.Message); }
    }
    private void BackClicked(object sender,RoutedEventArgs e)=>Display();

    private async void PreviewClicked(object sender,RoutedEventArgs e)=>await RunAsync(async()=>{
        if(plan!=null || stale || sender is not Button {Visibility:Visibility.Visible}) return;
        var batch=Selected;
        if(batch?.State=="pending") {
            await RecordAsync(new {op="round.batchCheck",peer,batchId=batch.Id});
            return;
        }
        const string op="round.batchPreview";
        string action;
        object command;
        if(sender==Archive && batch?.State is "active" or "review" or "merged") {
            action="archive";
            command=new {op,peer,action,batchId=batch.Id};
        } else if(batch==null) {
            var root=Repository.Text;
            if(!RoundWorkPanel.LocalPath(root) || root!=root.Trim())
                throw new InvalidOperationException("请选择本机 Git 仓库根目录，或输入完整绝对路径。");
            action="start";
            command=new {op,peer,action,root};
        } else if(batch.State=="active" && sender==Preview) {
            var message=Message.Text;
            if(string.IsNullOrWhiteSpace(message) || message.Length>200 || message.Any(char.IsControl))
                throw new InvalidOperationException("请填写单行提交说明，最多 200 字。");
            action="finish";
            command=new {op,peer,action,batchId=batch.Id,message};
        } else {
            action=batch.State switch {
                "review" when sender==Preview=>"merge",
                "review" when sender==Cleanup=>"cleanup",
                "merged" when sender==Preview=>"cleanup",
                "active" when sender==CancelBatch=>"cancel",
                _=>throw new InvalidOperationException("请刷新并核对批次状态。")
            };
            command=new {op,peer,action,batchId=batch.Id};
        }
        var proof=(await send(command)).Deserialize<Plan>(options);
        if(proof?.Action!=action || string.IsNullOrWhiteSpace(proof.Token) || string.IsNullOrWhiteSpace(proof.Details) ||
           (action=="cleanup")!=proof.DeleteReview.HasValue ||
           proof.Stage!=null && !(action=="merge" && proof.Stage=="trial"))
            throw new InvalidOperationException("无法核实操作预览，请刷新后重试。");
        Display(proof);
    });
    private async void ApplyClicked(object sender,RoutedEventArgs e)=>await RunAsync(async()=>{
        if(stale || plan==null || plan.Stage=="conflict") return;
        var token=plan.Token;
        bool trial=plan.Stage=="trial";
        plan=null;
        if(trial) {
            var result=(await send(new {op="round.batchTrial",peer,token,confirmed=true})).Deserialize<Plan>(options);
            if(result?.Action!="merge" || string.IsNullOrWhiteSpace(result.Details) ||
               !(result.Stage=="confirm" && !string.IsNullOrWhiteSpace(result.Token) && result.Token!=token ||
                 result.Stage=="conflict" && result.Token==""))
                throw new InvalidOperationException("无法核实试合结果，请重新审查。");
            Display(result);
            return;
        }
        await RecordAsync(new {op="round.batchApply",peer,token,confirmed=true});
    });
    private async Task RecordAsync(object command)
    {
        stale=true;
        var receipt=(await send(command)).Deserialize<Receipt>(options)!;
        Result=receipt.Note;
        Message.Clear();
        await ReloadAsync(receipt.Batch?.Id);
        Say(receipt.Note);
    }
}
