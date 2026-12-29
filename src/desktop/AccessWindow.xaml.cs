using System.ComponentModel;
using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using Microsoft.Win32;

namespace YuanTable;

internal partial class AccessWindow : Window
{
    private record State(string Codex,string Agy,string CodexOverride,string AgyOverride,
        string CodexHome,string AgyHome,bool CodexIndex,bool AgyIndex,string SettingsFile,
        bool Installed,bool Enabled,bool Available,bool Matched,bool Connected,string ConfigFile,
        string ComponentDir,string BackupDir,string InstalledBase,string Base,string Node,string Problem,
        bool CanEnable,bool CanDisable,bool CanUninstall,string Notice,Hook[]? Hooks=null,Plugin[]? Plugins=null);
    private sealed class Plugin
    {
        public string Id {get;init;}="";
        public string Name {get;init;}="";
        public string Problem {get;init;}="";
        public int Generation {get;init;}
        public bool Live {get;init;}
        public bool Pending {get;init;}
        public bool Observed {get;init;}
        public bool Legacy {get;init;}
        public bool Participant {get;set;}
        public bool Execution {get;set;}
        public bool Approval {get;set;}
        public bool Ready=>string.IsNullOrWhiteSpace(Problem);
        public string Summary=>Name+"　·　"+(!Ready?Problem:Pending?
            (Observed?"已检测到插件写前事件，可核对交接":"旧钩子仍在工作。请在原程序核对信任，重新加载并使用一次工具，再点重新检测。"):
            Live?"插件已登记，加载和信任请在原程序核对":Generation==1?"参会插件可升级":Legacy?"独立钩子可迁移":"未安装");
        public string Label=>Live?"保存功能…":Generation==1 || Legacy?"升级并迁移…":"安装插件…";
        public string Save=>"plugin."+Id+".save";
        public string Activate=>"plugin."+Id+".activate";
        public string Remove=>"plugin."+Id+".remove";
        public Visibility Handover=>Pending?Visibility.Visible:Visibility.Collapsed;
        public Visibility Installed=>Live?Visibility.Visible:Visibility.Collapsed;
    }
    private record Hook(string Id,string Name,bool Installed,string Problem,string ConfigFile,bool Guarded=false,bool Approval=false)
    {
        public bool CanChange=>string.IsNullOrWhiteSpace(Problem);
        public Visibility ProblemVisibility=>CanChange?Visibility.Collapsed:Visibility.Visible;
        public string Summary=>Name+"　·　"+(!CanChange?"登记状态待核对":!Installed?"未登记":
            Guarded?"已登记提醒与写前检查":"已登记旧版，仅支持提醒")+
            (Id!="codex" || !CanChange?"":Approval?"　·　PermissionRequest 已登记":
                Installed?"\n未登记 PermissionRequest。如需在圆桌审批，请先移除旧版，再预览并确认安装新版。":
                "　·　PermissionRequest 未登记");
        public string Action=>"hook."+Id+(Installed?".remove":".enable");
        public string Label=>Installed?"移除钩子…":"安装钩子…";
        public string ActionName=>Name+" "+Label;
    }
    private record Approval(string Action,string Token);
    private readonly Func<object,Task<JsonElement>> send;
    private readonly string codexHomeNotice;
    private State? current;
    private Approval? approval;
    private string codex="", agy="";
    private bool busy;
    internal bool Changed {get;private set;}
    private bool Dirty=>current!=null && (codex!=current.CodexOverride || agy!=current.AgyOverride);

    internal AccessWindow(Func<object,Task<JsonElement>> send,string codexHomeNotice)
    {
        this.send=send;
        this.codexHomeNotice=codexHomeNotice;
        InitializeComponent();
        Height=Math.Min(Height,SystemParameters.WorkArea.Height);
        Width=Math.Min(Width,SystemParameters.WorkArea.Width);
    }

    private void Status(string message,bool error=false)
    {
        Result.Text=message;
        Result.Foreground=error?Brushes.SandyBrown:(Brush)FindResource("Ink");
        Result.ScrollToHome();
    }
    private async Task Run(string message,Func<Task> action)
    {
        if(busy) return;
        busy=true;
        Page.IsEnabled=Review.IsEnabled=false;
        Status(message);
        try {await action();}
        catch(Exception e) {Status(e.Message,true);}
        finally {
            busy=false;
            Page.IsEnabled=Review.IsEnabled=true;
            Done.Content=Changed?"完成":"跳过";
            if(approval!=null) Cancel.Focus();
        }
    }

    private async void OnReady(object sender,RoutedEventArgs e)=>await Probe();
    private async void RefreshClicked(object sender,RoutedEventArgs e)=>await Probe();
    private Task Probe()=>Run("正在只读检测本机接入…",async()=>{
        Settings.IsEnabled=false;
        ApplyState(await send(new {op="access.status"}),"检测完成。没有更改本机配置。");
    });
    private void ApplyState(JsonElement response,string fallback)
    {
        var s=response.Deserialize<State>(new JsonSerializerOptions {PropertyNameCaseInsensitive=true,
            RespectRequiredConstructorParameters=true})??throw new InvalidDataException("未收到接入状态。");
        current=s;
        Connection.Text=s.Connected?"●  已连接":"○  未连接";
        Connection.Foreground=s.Connected?(Brush)FindResource("Mint"):Brushes.SandyBrown;
        bool problem=!string.IsNullOrWhiteSpace(s.Problem);
        bool migration=s.Installed && !string.Equals(s.InstalledBase,s.Base,StringComparison.OrdinalIgnoreCase);
        var installation=!s.Installed?"未安装":migration?"已安装，绑定其他圆桌目录":
            s.Matched?"已安装，与当前版本匹配":"已安装，版本或路径需核对";
        ComponentState.Text=problem?"组件状态待核实":installation+(s.Enabled?"　·　已启用":"　·　未启用")+
            (s.Available?"":"　·　安装所需的程序或文件不全")+(s.Enabled && !s.CanUninstall?"　·　卸载前请先停用":"");
        ComponentPath.Text="组件位置　"+s.ComponentDir;
        ComponentPath.Visibility=string.IsNullOrEmpty(s.ComponentDir)?Visibility.Collapsed:Visibility.Visible;
        ComponentPath.ToolTip=s.ComponentDir;
        Problem.Text=s.Problem;
        Problem.Visibility=problem?Visibility.Visible:Visibility.Collapsed;
        HookRows.ItemsSource=s.Hooks;
        var unified=s.Plugins is {Length:>0};
        PluginRows.ItemsSource=s.Plugins;
        PluginPanel.Visibility=unified?Visibility.Visible:Visibility.Collapsed;
        HookPanel.Visibility=!unified && s.Hooks is {Length:>0}?Visibility.Visible:Visibility.Collapsed;
        Enable.Content=!s.Installed?"安装并启用…":migration?"迁移并启用…":!s.Matched?"更新并启用…":"启用…";
        Locations.Text=string.Join("\n",new[] {
            "Codex 数据目录　"+s.CodexHome,"反重力数据目录　"+s.AgyHome,
            "本机路径设置　"+s.SettingsFile,"圆桌程序目录　"+s.Base,"Node.js　"+s.Node,
            "组件配置　"+s.ConfigFile,"组件目录　"+s.ComponentDir,"配置备份目录　"+s.BackupDir,
            "已登记的圆桌目录　"+(string.IsNullOrWhiteSpace(s.InstalledBase)?"无":s.InstalledBase)
        });
        ResetSelection();
        Settings.IsEnabled=true;
        Status(string.IsNullOrWhiteSpace(s.Notice)?fallback:s.Notice);
    }

    private void ResetSelection()
    {
        codex=current!.CodexOverride;
        agy=current.AgyOverride;
        ShowSelection();
    }
    private static void ProgramPath(TextBlock state,TextBox path,string selected,string saved,
        string detected,bool indexed,string name)
    {
        bool pending=selected!=saved;
        bool found=!string.IsNullOrWhiteSpace(detected);
        var indexLabel=name=="codex.exe"?"会话目录":"会话索引";
        state.Text=(pending?selected==""?"待保存 · 恢复自动":"待保存 · 手动指定":
            (saved==""?"自动检测":"手动指定")+(found?" · 已找到程序":" · 未找到程序"))+
            (indexed?"　/　已找到":"　/　未找到")+indexLabel;
        state.Foreground=pending || !found || !indexed?Brushes.SandyBrown:(Brush)state.FindResource("Mint");
        path.Text=selected!=""?selected:pending?"保存后自动查找 "+name:found?detected:"请选择 "+name;
        path.ToolTip=path.Text;
        path.ScrollToHome();
    }
    private void ShowSelection()
    {
        var s=current!;
        ProgramPath(CodexState,CodexPath,codex,s.CodexOverride,s.Codex,s.CodexIndex,"codex.exe");
        if(codexHomeNotice.Length>0) CodexState.Text+="\n"+codexHomeNotice;
        ProgramPath(AgyState,AgyPath,agy,s.AgyOverride,s.Agy,s.AgyIndex,"Antigravity.exe 或 language_server.exe");
        AutoCodex.IsEnabled=codex!="";
        AutoAgy.IsEnabled=agy!="";
        Save.IsEnabled=Undo.IsEnabled=Dirty;
        Refresh.IsEnabled=!Dirty;
        Enable.IsEnabled=!Dirty && s.CanEnable;
        Disable.IsEnabled=!Dirty && s.CanDisable;
        Uninstall.IsEnabled=!Dirty && s.CanUninstall;
        HookRows.IsEnabled=!Dirty;
        PluginRows.IsEnabled=!Dirty;
        PathHint.Text=Dirty?"路径尚未保存。已有组件需另行确认更新后才会使用新路径。":
            "保存路径只影响圆桌。已有组件需要另行确认更新。";
    }
    private void BrowseClicked(object sender,RoutedEventArgs e)
    {
        bool first=(string)((Button)sender).Tag=="codex";
        string[] names=first?["codex.exe"]:["Antigravity.exe","language_server.exe"];
        var name=string.Join(" 或 ",names);
        var picker=new OpenFileDialog {Title="选择 "+name,Filter=name+"|"+string.Join(";",names),
            CheckFileExists=true,CheckPathExists=true,RestoreDirectory=true};
        try {
            if(picker.ShowDialog(this)!=true) return;
            var file=picker.FileName;
            if(!Path.IsPathFullyQualified(file) || !names.Contains(Path.GetFileName(file),StringComparer.OrdinalIgnoreCase))
                throw new InvalidDataException("请选择 "+name+"。");
            SelectPath(first,file);
        } catch(Exception ex) {Status(ex.Message,true);}
    }
    private void AutoClicked(object sender,RoutedEventArgs e)=>SelectPath((string)((Button)sender).Tag=="codex","");
    private void SelectPath(bool first,string path)
    {
        if(first) codex=path; else agy=path;
        ShowSelection();
        Status(Dirty?"请只选择可信程序。关闭窗口会丢弃未保存的选择，保存或撤销后可以重新检测。":"路径未变更。");
    }
    private void UndoClicked(object sender,RoutedEventArgs e)
    {
        ResetSelection();
        Status("已撤销未保存的选择。");
    }
    private async void SaveClicked(object sender,RoutedEventArgs e)
    {
        if(!Dirty || approval!=null) return;
        await Run("正在保存圆桌的路径设置…",async()=>{
            var result=await send(new {op="access.paths",codex,agy});
            Changed=true;
            ApplyState(result,"路径已保存，未变更组件。");
        });
    }
    private async void ReviewClicked(object sender,RoutedEventArgs e)
    {
        var button=(Button)sender;
        if(!button.IsEnabled || Dirty || approval!=null) return;
        var action=(string)button.Tag;
        await Run("正在核对本机接入变更…",async()=>{
            var data=await send(button.DataContext is Plugin p?
                new {op="access.preview",action,features=new {participant=p.Participant,execution=p.Execution,approval=p.Execution && p.Approval}}:
                (object)new {op="access.preview",action});
            var token=data.GetProperty("token").GetString();
            var detail=data.GetProperty("detail").GetString();
            var label=data.GetProperty("confirmLabel").GetString();
            if(string.IsNullOrWhiteSpace(token) || string.IsNullOrWhiteSpace(detail) || string.IsNullOrWhiteSpace(label))
                throw new InvalidDataException("变更预览不完整，请重新检测。");
            ReviewTitle.Text=button.DataContext is Plugin item?"核对插件变更　·　"+item.Name:button.DataContext is Hook hook?
                "核对执行钩子　·　"+hook.ActionName.TrimEnd('…'):
                "核对反重力组件变更　·　"+button.Content.ToString()!.TrimEnd('…');
            Detail.Text=detail;
            Confirm.Content=label;
            approval=new(action,token);
            Page.Visibility=Visibility.Collapsed;
            Review.Visibility=Visibility.Visible;
            Detail.ScrollToHome();
        });
    }
    private void LeaveReview()
    {
        approval=null;
        Review.Visibility=Visibility.Collapsed;
        Page.Visibility=Visibility.Visible;
        Detail.Clear();
        Status("已返回，未应用变更。");
    }
    private void CancelClicked(object sender,RoutedEventArgs e)=>LeaveReview();
    private async void ConfirmClicked(object sender,RoutedEventArgs e)
    {
        if(busy || approval is not { } plan) return;
        LeaveReview();
        await Run("正在应用已确认的接入变更，请稍候…",async()=>{
            Settings.IsEnabled=false;
            try {
                var result=await send(new {op="access.apply",action=plan.Action,token=plan.Token,confirmed=true});
                Changed=true;
                ApplyState(result,"操作已完成。可重新检测连接状态。");
            } catch(Exception ex) {
                Status(ex.Message+"\n请重新检测，核实当前状态。",true);
            }
        });
    }
    private void ToggleClicked(object sender,RoutedEventArgs e)
    {
        bool expand=Locations.Visibility!=Visibility.Visible;
        Locations.Visibility=expand?Visibility.Visible:Visibility.Collapsed;
        ToggleInfo.Content=expand?"收起检测路径":"查看检测路径";
        if(expand) Locations.BringIntoView();
    }
    private void OnKey(object sender,KeyEventArgs e)
    {
        if(e.Key!=Key.Escape) return;
        e.Handled=true;
        if(busy) return;
        if(approval!=null) LeaveReview();
        else Close();
    }
    private void DoneClicked(object sender,RoutedEventArgs e)=>Close();
    protected override void OnClosing(CancelEventArgs e)
    {
        base.OnClosing(e);
        if(busy) e.Cancel=true;
    }
}
