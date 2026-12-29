using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;

namespace YuanTable;

// Offscreen WPF only. The fake transport cannot reach an installed engine,
// a native file picker, the desktop client, or the user's settings.
internal static class AccessSmoke
{
    internal static async Task RunAsync()
    {
        bool installed=false,enabled=false,reject=false;
        bool showHooks=false,codexHook=false,agyHook=false,approval=false;
        bool unified=false;
        string hookProblem="";
        string codex=@"X:\fixture\codex.exe",agy=@"X:\fixture\language_server.exe";
        var calls=new List<string>();
        var allowApply=new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        string? token=null;
        const string detail="逐项核对本次操作\n配置与备份位置\n保留其他集成";
        JsonElement State(string notice)=>JsonSerializer.SerializeToElement(new {
            codex=codex==""?@"X:\auto\codex.exe":codex,agy=agy==""?@"X:\auto\language_server.exe":agy,
            codexOverride=codex,agyOverride=agy,codexHome="codex-data",agyHome="agy-data",
            codexIndex=true,agyIndex=false,settingsFile="fixture.json",installed,enabled,
            available=true,matched=installed,connected=false,configFile="fixture-config",componentDir="fixture-sidecar",
            backupDir="fixture-backup",installedBase=installed?"fixture-app":"",@base="fixture-app",node="fixture-node",
            problem="",canEnable=!enabled,canDisable=enabled,canUninstall=installed && !enabled,notice,
            plugins=unified?new[]{new {id="codex",name="Codex",generation=2,live=true,pending=true,
                legacy=true,participant=true,execution=true,approval=true,observed=false,problem=""}}:null,
            hooks=showHooks?new[] {
                new {id="codex",name="Codex",installed=codexHook,problem="",configFile="codex-hooks",guarded=codexHook,approval},
                new {id="agy",name="Antigravity App",installed=agyHook,problem=hookProblem,configFile="agy-hooks",guarded=false,approval=false}
            }:null
        },new JsonSerializerOptions { DefaultIgnoreCondition=System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull });
        static void Check(bool ok,string step)
        {
            if(!ok) throw new IOException("Access window: "+step);
        }
        async Task<JsonElement> Send(object command)
        {
            var data=JsonSerializer.SerializeToElement(command);
            var op=data.GetProperty("op").GetString()!;
            calls.Add(op);
            if(op=="access.status") return State("");
            if(op=="access.paths") {
                codex=data.GetProperty("codex").GetString()!;
                agy=data.GetProperty("agy").GetString()!;
                return State("仅保存本机路径");
            }
            var action=data.GetProperty("action").GetString()!;
            if(op=="access.preview") {
                if(action=="plugin.codex.save") {
                    var options=data.GetProperty("features");
                    Check(options.GetProperty("participant").GetBoolean() &&
                        !options.GetProperty("execution").GetBoolean() && !options.GetProperty("approval").GetBoolean(),
                        "execution off excludes approval");
                }
                token=action+"-"+calls.Count;
                return JsonSerializer.SerializeToElement(new {token,detail,confirmLabel="手动确认 "+action});
            }
            Check(op=="access.apply" && data.GetProperty("confirmed").GetBoolean() &&
                token!=null && token.StartsWith(action+"-") && data.GetProperty("token").GetString()==token,
                "unexpected command or stale approval");
            token=null;
            await allowApply.Task;
            if(reject) throw new IOException("配置已变化");
            if(action is "hook.codex.enable" or "hook.codex.remove") codexHook=action=="hook.codex.enable";
            else if(action is "hook.agy.enable" or "hook.agy.remove") agyHook=action=="hook.agy.enable";
            else {
                Check(action is "enable" or "disable" or "uninstall","invalid component action");
                installed=action!="uninstall";
                enabled=action=="enable";
            }
            return State("已处理 "+action+"，备份在 fixture-backup");
        }
        const string userHome=@"X:\工具 集\codex-home";
        var child=new Dictionary<string,string?>(StringComparer.OrdinalIgnoreCase) {["Path"]=@"X:\Windows"};
        Check(CoreClient.SupplyCodexHome(child,()=>null)=="" && child.Count==1,"unconfigured default home");
        foreach(var invalid in new[]{@"relative",@"X:sessions",@"\\host\share",@"\\?\X:\profile",@"X:\foo:bar"})
            Check(CoreClient.SupplyCodexHome(child,()=>invalid).Contains("默认目录") && child.Count==1,
                "invalid registry path must not be injected");
        Check(CoreClient.SupplyCodexHome(child,()=>throw new UnauthorizedAccessException()).Contains("无法读取")
            && child.Count==1,"registry access failure must be visible");
        var notice=CoreClient.SupplyCodexHome(child,()=>userHome);
        Check(child["CODEX_HOME"]==userHome && child["Path"]==@"X:\Windows" && child.Count==2 &&
            notice.Contains("Windows 用户变量"),"missing inherited home and CLI path");
        child["codex_home"]=@"X:\explicit";
        Check(CoreClient.SupplyCodexHome(child,()=>throw new IOException("unexpected registry read"))=="" &&
            child["CODEX_HOME"]==@"X:\explicit","explicit profile must win even when unavailable");
        var window=new AccessWindow(Send,notice);
        var root=(FrameworkElement)window.Content;
        void Layout()
        {
            root.Measure(new Size(604,410));
            root.Arrange(new Rect(0,0,604,410));
            root.UpdateLayout();
        }
        void Click(Button button)
        {
            Check(button.IsEnabled && button.Visibility==Visibility.Visible,button.Name+" disabled");
            button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        }
        Button HookButton(int index,string action)
        {
            Layout();
            var rows=window.HookRows;
            var presenter=(ContentPresenter)rows.ItemContainerGenerator.ContainerFromIndex(index);
            var button=(Button)rows.ItemTemplate.FindName("HookAction",presenter);
            Check((string)button.Tag==action,"unexpected hook action for "+action);
            return button;
        }
        string HookSummary(int index)
        {
            Layout();
            var rows=window.HookRows;
            var presenter=(ContentPresenter)rows.ItemContainerGenerator.ContainerFromIndex(index);
            return ((TextBlock)rows.ItemTemplate.FindName("HookSummary",presenter)).Text;
        }
        try {
            window.RaiseEvent(new RoutedEventArgs(FrameworkElement.LoadedEvent));
            Layout();
            Check(window.CodexState.Text.Contains(notice),"home source must be visible");
            Check(calls.SequenceEqual(["access.status"]) && !window.Changed && window.Done.IsEnabled &&
                window.Enable.IsEnabled && !window.Disable.IsEnabled && !window.Uninstall.IsEnabled &&
                window.HookPanel.Visibility==Visibility.Collapsed,
                "opening must be read-only and skippable: "+window.Result.Text);
            showHooks=true;
            Click(window.Refresh);
            Click(window.AutoCodex);
            Check(window.Save.IsEnabled && !window.Enable.IsEnabled &&
                !HookButton(0,"hook.codex.enable").IsEnabled && calls.Count==2,"pending program choice");
            Click(window.Undo);
            Check(window.CodexPath.Text==codex && window.Enable.IsEnabled &&
                HookButton(0,"hook.codex.enable").IsEnabled && calls.Count==2,"undo selection");
            Click(window.AutoCodex);
            Click(window.AutoAgy);
            Click(window.Save);
            Check(window.Changed && calls.SequenceEqual(["access.status","access.status","access.paths"]) && codex=="" && agy=="" &&
                window.CodexPath.Text==@"X:\auto\codex.exe" && window.Result.Text=="仅保存本机路径" &&
                window.HookPanel.Visibility==Visibility.Visible && !codexHook && !agyHook,
                "restore automatic paths without component changes");
            Click(window.Enable);
            Layout();
            Check(calls.Last()=="access.preview" && window.Review.Visibility==Visibility.Visible &&
                window.Detail.Text==detail && window.Confirm.Content.ToString()=="手动确认 enable" &&
                !window.Confirm.IsDefault && !installed,"approval details");
            Click(window.Cancel);
            Check(window.Review.Visibility==Visibility.Collapsed && calls.Count==4 && !installed,"cancel approval");
            Click(window.Enable);
            Click(window.Confirm);
            Check(!window.Done.IsEnabled && !window.Refresh.IsEnabled && !installed,"busy operation");
            window.Confirm.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            allowApply.SetResult(true);
            using var timeout=new CancellationTokenSource(TimeSpan.FromSeconds(5));
            while(!window.Done.IsEnabled) await Task.Delay(15,timeout.Token);
            Check(calls.Count(s=>s=="access.apply")==1 && enabled && window.Disable.IsEnabled &&
                !window.Uninstall.IsEnabled && window.Result.Text.Contains("fixture-backup") &&
                window.Connection.Text.Contains("未连接"),"install once, independent heartbeat");
            Click(window.Disable);
            Click(window.Confirm);
            Check(installed && !enabled && !window.Disable.IsEnabled,"disable without uninstall");
            reject=true;
            Click(window.Uninstall);
            Click(window.Confirm);
            Check(installed && window.Result.Text.Contains("配置已变化") && !window.Uninstall.IsEnabled,
                "failed approval requires a new probe");
            reject=false;
            Click(window.Refresh);
            Click(window.Uninstall);
            Click(window.Confirm);
            Check(!installed && !window.Uninstall.IsEnabled && window.Result.Text.Contains("uninstall"),"fresh uninstall approval");
            Check(!codexHook && !agyHook,"Sidecar operations must not install hooks");
            Click(HookButton(0,"hook.codex.enable"));
            Check(window.ReviewTitle.Text.Contains("Codex") && !codexHook &&
                window.Confirm.Content.ToString()=="手动确认 hook.codex.enable","hook preview");
            Click(window.Cancel);
            Check(calls.Last()=="access.preview" && !codexHook,"cancel hook registration");
            Click(HookButton(0,"hook.codex.enable"));
            Click(window.Confirm);
            Check(codexHook && !agyHook && !installed,"register Codex hook alone");
            Check(HookSummary(0).Contains("未登记 PermissionRequest") && HookSummary(0).Contains("先移除"),"older check-only hook");
            approval=true;
            hookProblem="配置冲突";
            Click(window.Refresh);
            Check(!HookButton(1,"hook.agy.enable").IsEnabled && HookButton(0,"hook.codex.remove").IsEnabled,
                "conflict must disable only the affected engine");
            hookProblem="";
            Click(window.Refresh);
            Click(HookButton(1,"hook.agy.enable"));
            Check(window.ReviewTitle.Text.Contains("Antigravity App") && !agyHook,"Antigravity hook preview");
            Click(window.Confirm);
            Check(codexHook && agyHook && !installed,"both registered without Sidecar");
            Check(HookSummary(0).Contains("写前检查") && HookSummary(0).Contains("PermissionRequest 已登记") &&
                HookSummary(1).Contains("仅支持提醒"),
                "distinguish current hooks from legacy reminders");
            Click(HookButton(0,"hook.codex.remove"));
            Click(window.Confirm);
            Check(!codexHook && agyHook,"independent removal");
            Click(HookButton(1,"hook.agy.remove"));
            Click(window.Confirm);
            Check(!codexHook && !agyHook && !installed,"remove remaining reminder");
            unified=true;
            Click(window.Refresh);
            Layout();
            Check(window.PluginPanel.Visibility==Visibility.Visible && window.HookPanel.Visibility==Visibility.Collapsed,
                "only one plugin panel");
            var plugins=window.PluginRows;
            var p=(ContentPresenter)plugins.ItemContainerGenerator.ContainerFromIndex(0);
            ((CheckBox)plugins.ItemTemplate.FindName("ExecutionOption",p)).IsChecked=false;
            Click((Button)plugins.ItemTemplate.FindName("PluginSave",p));
            Check(window.Confirm.Content.ToString()=="手动确认 plugin.codex.save","preview plugin features");
        }
        finally {window.Close();}
    }
}
