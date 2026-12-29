using System.IO;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Documents;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace YuanTable;

internal static class DesktopSmoke
{
    [DllImport("user32.dll", ExactSpelling=true)]
    private static extern nint SendMessageW(nint hwnd, uint message, nint wParam, nint lParam);

    // Opt in on a desktop. This window never connects to a core or sends input to another app.
    private static async Task CheckWindowChromeAsync()
    {
        const uint WM_NCHITTEST=0x84;
        const int HTCLIENT=1, HTCAPTION=2, HTLEFT=10, HTTOP=12;
        var work=SystemParameters.WorkArea;
        var win=new MainWindow { ShowActivated=false, ShowInTaskbar=false,
            WindowStartupLocation=WindowStartupLocation.Manual, Left=work.Left+10, Top=work.Top+10 };
        win.Width=win.MinWidth;
        win.Height=win.MinHeight;
        win.Chat.Visibility=Visibility.Collapsed;
        var round=win.Round;
        round.Visibility=round.ModeBar.Visibility=Visibility.Visible;
        round.PageTitle.Text=new string('桌',48);
        var buttons=new[]{win.MinimizeButton,win.MaximizeButton,win.CloseButton,round.Back,
            round.ChatMode,round.TopicMode,round.ExecuteMode,round.Minutes,round.Board,round.More};
        foreach(var button in buttons) {
            button.Visibility=Visibility.Visible;
            button.IsEnabled=true;
        }
        try {
            win.Show();
            var hwnd=new WindowInteropHelper(win).Handle;
            void Hit(FrameworkElement target, int expected, Point? point=null) {
                var local=point??new Point(target.ActualWidth/2,target.ActualHeight/2);
                var screen=target.PointToScreen(local);
                int xy=((int)Math.Round(screen.X)&0xffff) | ((int)Math.Round(screen.Y)<<16);
                var actual=SendMessageW(hwnd,WM_NCHITTEST,0,xy);
                if(actual!=expected || target is Button &&
                    (win.InputHitTest(win.PointFromScreen(screen)) is not { } hit || hit!=target.InputHitTest(local)))
                    throw new IOException($"Chrome {win.WindowState} {target.Name} at {screen}: expected {expected}, got {actual} or obscured");
            }
            foreach(var state in new[]{WindowState.Normal,WindowState.Maximized,WindowState.Normal}) {
                if(win.WindowState!=state) {
                    Click(win.MaximizeButton);
                    await WaitUntil(()=>win.WindowState==state);
                }
                win.UpdateLayout();
                if(!Equals(win.MaximizeButton.ToolTip,state==WindowState.Maximized?"还原":"最大化"))
                    throw new IOException($"Unexpected caption action in {state}");
                if(state==WindowState.Normal) {
                    Hit(win,HTLEFT,new Point(2,120));
                    Hit(win,HTTOP,new Point(100,2));
                    if(win.Surface.Margin!=default(Thickness)) throw new IOException("Window kept the maximized frame");
                } else if(work.Width>=win.MinWidth && work.Height>=win.MinHeight) {
                    var scale=PresentationSource.FromVisual(win)!.CompositionTarget!.TransformToDevice;
                    var start=win.Surface.PointToScreen(new Point());
                    var end=win.Surface.PointToScreen(new Point(win.Surface.ActualWidth,win.Surface.ActualHeight));
                    if((start-scale.Transform(work.TopLeft)).Length>2 || (end-scale.Transform(work.BottomRight)).Length>2)
                        throw new IOException($"Maximized content {start} to {end} does not match {work} at {scale}");
                }
                Hit(round.PageTitle,HTCAPTION);
                foreach(var button in buttons) Hit(button,HTCLIENT);
            }
            round.Visibility=Visibility.Collapsed;
            var chat=win.Chat;
            chat.Visibility=chat.Conversation.Visibility=Visibility.Visible;
            chat.Conversation.IsEnabled=true;
            chat.Welcome.Visibility=Visibility.Collapsed;
            chat.Title.Text=new string('群',48);
            foreach(var button in new[]{chat.OpenRounds,chat.Invite,chat.ShowSeats}) {
                button.Visibility=Visibility.Visible;
                button.IsEnabled=true;
            }
            win.UpdateLayout();
            Hit(chat.Title,HTCAPTION);
            Hit(chat.OpenRounds,HTCLIENT);
            Hit(chat.Invite,HTCLIENT);
            Hit(chat.ShowSeats,HTCLIENT);
            Click(win.MinimizeButton);
            await WaitUntil(()=>win.WindowState==WindowState.Minimized);
            win.WindowState=WindowState.Normal;
            // Shut down the isolated client first so WindowClosing won't exit the test process.
            await win.StopAsync();
            Click(win.CloseButton);
            await WaitUntil(()=>!win.IsVisible);
            Console.WriteLine("Window chrome and caption controls OK");
        }
        finally { if(win.IsVisible) win.Hide(); }
    }

    private static async Task WaitUntil(Func<bool> test)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (!test()) await Task.Delay(30, deadline.Token);
    }

    private static void Click(Button button)
    {
        if (!button.IsEnabled || button.Visibility != Visibility.Visible)
            throw new InvalidOperationException("Button not available: " + button.Name);
        button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
    }

    private static IEnumerable<Button> Buttons(DependencyObject parent)=>Descendants<Button>(parent);

    private static IEnumerable<T> Descendants<T>(DependencyObject parent) where T:DependencyObject
    {
        for (int i=0;i<VisualTreeHelper.GetChildrenCount(parent);i++) {
            var child=VisualTreeHelper.GetChild(parent,i);
            if (child is T match) yield return match;
            foreach (var nested in Descendants<T>(child)) yield return nested;
        }
    }

    internal static void Capture(MainWindow win, string filename="preview.png", int width=1140, int height=770)
    {
        var root = (FrameworkElement)win.Content;
        root.Measure(new Size(width, height));
        root.Arrange(new Rect(0, 0, width, height));
        root.UpdateLayout();
        var bitmap = new RenderTargetBitmap(width,height,96,96,PixelFormats.Pbgra32);
        bitmap.Render(root);
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(bitmap));
        using var file = File.Create(Path.Combine(AppContext.BaseDirectory, filename));
        encoder.Save(file);
    }

    private static void ArrangeRoom(MainWindow win,int width)
    {
        var root=(FrameworkElement)win.Content;
        root.Measure(new Size(width,800));
        root.Arrange(new Rect(0,0,width,800));
        root.UpdateLayout();
    }

    private static void CheckDividers(MainWindow win)
    {
        var room=win.Round;
        void Drag(GridSplitter bar,int dx) {
            bar.RaiseEvent(new DragStartedEventArgs(0,0){RoutedEvent=Thumb.DragStartedEvent});
            bar.RaiseEvent(new DragDeltaEventArgs(dx,0){RoutedEvent=Thumb.DragDeltaEvent});
            room.Body.UpdateLayout();
            bar.RaiseEvent(new DragCompletedEventArgs(dx,0,false){RoutedEvent=Thumb.DragCompletedEvent});
            room.Body.UpdateLayout();
        }
        void Check(double left,double right) {
            if(Math.Abs(room.SideColumn.ActualWidth-left)>1 || Math.Abs(room.SettingsColumn.ActualWidth-right)>1 ||
               room.Body.ColumnDefinitions[1].ActualWidth<439 || !room.Body.ColumnDefinitions[1].Width.IsStar)
                throw new IOException($"Expected columns {left}/*/{right}, got {room.SideColumn.ActualWidth}/{room.Body.ColumnDefinitions[1].ActualWidth}/{room.SettingsColumn.ActualWidth}");
        }
        ArrangeRoom(win,1280);
        Check(224,320);
        if(Math.Abs(room.Rail.ActualWidth-54)>1 || room.ShelfContacts!=room.Rail.AddressBook)
            throw new IOException("Missing navigation or contacts target at desktop width");
        Drag(room.ShelfDivider,4000);
        Check(room.Body.ActualWidth-320-440,320);
        Drag(room.ShelfDivider,-4000);
        Check(144,320);
        Drag(room.SettingsDivider,-4000);
        Check(144,room.Body.ActualWidth-144-440);
        Drag(room.SettingsDivider,4000);
        Check(144,300);
        Drag(room.ShelfDivider,80);
        Drag(room.SettingsDivider,-20);
        Check(224,320);
        Drag(room.ShelfDivider,48);
        Drag(room.SettingsDivider,-40);
        Check(272,360);
        Click(room.SettingsToggle);
        ArrangeRoom(win,1280);
        Check(272,0);
        if(room.SettingsDivider.Visibility!=Visibility.Collapsed) throw new IOException("Hidden settings still draggable");
        Click(room.SettingsToggle);
        ArrangeRoom(win,916);
        if(Math.Abs(room.Rail.ActualWidth-32)>1) throw new IOException("Compact navigation consumed a desk column");
        if(room.SideColumn.ActualWidth<143 || room.SettingsColumn.ActualWidth<299 ||
           room.Body.ColumnDefinitions[1].ActualWidth<439)
            throw new IOException("Narrow window lost column minimums");
        ArrangeRoom(win,1280);
        Check(272,360);
        foreach(var bar in new[]{room.ShelfDivider,room.SettingsDivider}) {
            bar.RaiseEvent(new MouseButtonEventArgs(Mouse.PrimaryDevice,0,MouseButton.Left) {
                RoutedEvent=Control.PreviewMouseDoubleClickEvent
            });
            ArrangeRoom(win,1280);
            Check(224,bar==room.ShelfDivider?360:320);
        }
        Drag(room.ShelfDivider,24);
        Drag(room.SettingsDivider,-12);
        Check(248,332);
        CheckLongTableDrag(win);
    }

    private static void CheckLongTableDrag(MainWindow win,bool staged=false)
    {
        var room=win.Round;
        var stream=staged?room.StagedMessages:room.Feed;
        var original=stream.ItemsSource;
        const string paragraph="一条用于核对换行位置的示例。切换窗口宽度时，中间的消息应当继续显示，左右分隔线应该紧跟指针移动。";
        string sample="### 多人讨论\n\n**检查显示**　🙂\n\n"+string.Join("\n\n",Enumerable.Repeat(paragraph+paragraph,4));
        stream.ItemsSource=Enumerable.Range(1,40).Select(i=>new {
            Id=i.ToString(),Label="未发送",Actions=Visibility.Visible,Edit="编辑",
            Number=i,Text=sample,Heading="成员 "+i,Color=Brushes.White,TimeLabel="12:00",IsInstruction=false,
            PlainText=false,FirstLine="",TopicLabel="",TopicVisibility=Visibility.Collapsed,
            CanMember=Visibility.Visible,CanCorrect=Visibility.Collapsed,CanQuote=Visibility.Visible
        }).ToArray();
        try {
            ArrangeRoom(win,1280);
            room.Scroll.ScrollToVerticalOffset(room.Scroll.ScrollableHeight/2);
            room.Body.UpdateLayout();
            if(room.Scroll.ScrollableHeight<2000) throw new IOException("Missing long conversation fixture");
            if(room.Scroll.Template.FindName("PART_VerticalScrollBar",room.Scroll) is not ScrollBar scrollBar ||
               scrollBar.Template.FindName("PART_Track",scrollBar) is not Track track ||
               track.Thumb.Template.FindName("Grip",track.Thumb) is not Border {Background:SolidColorBrush grip} ||
               grip.Color!=Color.FromRgb(0x61,0x75,0x81))
                throw new IOException("Conversation did not use the dark scroll thumb");
            var rows=Enumerable.Range(0,stream.Items.Count)
                .Select(i=>(FrameworkElement)stream.ItemContainerGenerator.ContainerFromIndex(i)).ToArray();
            double Top(FrameworkElement row)=>row.TranslatePoint(new Point(),room.Scroll).Y;
            var anchor=rows.First(r=>Top(r)+r.ActualHeight>0);
            var fraction=-Top(anchor)/anchor.ActualHeight;
            double rowWidth=anchor.ActualWidth;
            var bar=room.ShelfDivider;
            double start=room.SideColumn.ActualWidth;
            var timer=Stopwatch.StartNew();
            bar.RaiseEvent(new DragStartedEventArgs(0,0){RoutedEvent=Thumb.DragStartedEvent});
            for(int step=1;step<=10;step++) {
                bar.RaiseEvent(new DragDeltaEventArgs(6,0){RoutedEvent=Thumb.DragDeltaEvent});
                room.Body.UpdateLayout();
                if(Math.Abs(room.SideColumn.ActualWidth-start-6*step)>1)
                    throw new IOException("Column did not track the divider");
            }
            var drag=timer.Elapsed.TotalMilliseconds;
            if(rows.Count(r=>double.IsNaN(r.Width))>5 || Math.Abs(anchor.ActualWidth-rowWidth+60)>1)
                throw new IOException("Off-screen messages reflowed or visible message did not resize");
            bar.RaiseEvent(new DragCompletedEventArgs(60,0,false){RoutedEvent=Thumb.DragCompletedEvent});
            room.Body.UpdateLayout();
            Console.WriteLine($"{stream.Name}: 40 messages, 10 layout passes: {drag:F1} ms, release: {timer.Elapsed.TotalMilliseconds-drag:F1} ms");
            if(rows.Any(r=>!double.IsNaN(r.Width)) || Math.Abs(Top(anchor)+anchor.ActualHeight*fraction)>2)
                throw new IOException("Reading position or flexible row width lost after drag");
            room.Scroll.ScrollToEnd();
            room.Body.UpdateLayout();
            bar.RaiseEvent(new DragStartedEventArgs(0,0){RoutedEvent=Thumb.DragStartedEvent});
            bar.RaiseEvent(new DragDeltaEventArgs(-60,0){RoutedEvent=Thumb.DragDeltaEvent});
            room.Body.UpdateLayout();
            bar.RaiseEvent(new DragCompletedEventArgs(-60,0,false){RoutedEvent=Thumb.DragCompletedEvent});
            room.Body.UpdateLayout();
            if(room.Scroll.ScrollableHeight-room.Scroll.VerticalOffset>2)
                throw new IOException("Resize detached the feed from its end");
            bar.RaiseEvent(new DragStartedEventArgs(0,0){RoutedEvent=Thumb.DragStartedEvent});
            bar.RaiseEvent(new DragCompletedEventArgs(0,0,true){RoutedEvent=Thumb.DragCompletedEvent});
            if(rows.Any(r=>!double.IsNaN(r.Width))) throw new IOException("Drag cancellation locked message widths");
        } finally { stream.ItemsSource=original; }
    }

    private static void CheckStagedChat(MainWindow win)
    {
        var room=win.Round;
        var bubbles=room.StagedMessages;
        ArrangeRoom(win,1280);
        if(!room.Scroll.IsAncestorOf(bubbles) || room.StagedPane.Visibility!=Visibility.Visible ||
           room.Empty.Visibility!=Visibility.Collapsed || room.StagedPane.ActualHeight==0 ||
           Descendants<TextBlock>(bubbles).Count(t=>t.Text.Contains("未发送"))!=2)
            throw new IOException("Missing unsent labels in the conversation or empty state overlaps the drafts");
        Click(Buttons(bubbles).First(b=>b.Content?.ToString()=="编辑"));
        if(room.Draft.Text!="这句留在闲聊") throw new IOException("Wrong chat bubble selected for editing");
        room.Draft.Text="改过的第一条";
        Click(room.Preview);
        room.Draft.Text=string.Join("\n",Enumerable.Repeat("这段长消息仅用于检查上屏滚动。",64));
        Click(room.Preview);
        ArrangeRoom(win,1280);
        if(bubbles.Items.Count!=3 || room.Scroll.ScrollableHeight<=0 ||
           room.Scroll.ScrollableHeight-room.Scroll.VerticalOffset>2)
            throw new IOException("Conversation did not follow the new draft bubble");
        Click(Buttons(bubbles).Last(b=>b.Content?.ToString()=="撤回"));
        ArrangeRoom(win,1280);
        if(!Descendants<MessageBody>(bubbles).Select(m=>m.Text).SequenceEqual(new[]{"改过的第一条","下一条也不上桌"}) ||
           room.Feed.Items.Count!=0 || room.Active || room.Review.Visibility==Visibility.Visible)
            throw new IOException("Editing or withdrawing a draft changed the wrong message or started delivery");
        CheckLongTableDrag(win,staged:true);
    }

    private static void CheckShelfBackground(RoundView round)
    {
        var list=new ListBox {Style=round.DeskList.Style};
        var shelf=new Border {Background=round.Shelf.Background,Child=list};
        var expected=((SolidColorBrush)shelf.Background).Color;
        foreach(var enabled in new[]{true,false,true}) {
            list.IsEnabled=enabled;
            shelf.Measure(new Size(224,380));
            shelf.Arrange(new Rect(0,0,224,380));
            shelf.UpdateLayout();
            var bitmap=new RenderTargetBitmap(224,380,96,96,PixelFormats.Pbgra32);
            bitmap.Render(shelf);
            var pixel=new byte[4];
            bitmap.CopyPixels(new Int32Rect(80,200,1,1),pixel,4,0);
            if(Color.FromArgb(pixel[3],pixel[2],pixel[1],pixel[0])!=expected)
                throw new IOException($"Shelf background changed while list enabled={enabled}");
        }
    }

    private static void CheckMessageBody(bool preview)
    {
        const string sample="提案收到了 😂🤣  我再核对一遍 👩🏽‍💻👍🏽\n第二行 ❤️  进度 ✅  收工 🎉🚀  原文 ✔︎";
        var body=new MessageBody { Margin=new Thickness(18,12,18,12) };
        var surface=new Border { Background=new SolidColorBrush(Color.FromRgb(20,25,30)), Child=body };
        TextElement.SetFontFamily(surface,new FontFamily("Microsoft YaHei UI"));
        TextElement.SetFontSize(body,14);
        TextElement.SetForeground(surface,Brushes.White);
        body.Text=sample;
        surface.Measure(new Size(440,double.PositiveInfinity));
        int h=(int)Math.Ceiling(surface.DesiredSize.Height);
        surface.Arrange(new Rect(0,0,440,h));
        surface.UpdateLayout();
        if (body.Child is not RichTextBox rich || !rich.IsReadOnly || body.ToolTip!=null)
            throw new IOException("Expected a selectable color message. "+body.ToolTip);
        var p=(Paragraph)rich.Document.Blocks.FirstBlock!;
        if (new TextRange(p.ContentStart,p.ContentEnd).Text.ReplaceLineEndings("\n")!=sample ||
            body.Text!=sample || p.Inlines.OfType<Run>().Any(r=>r.Text.Contains('\uFE0E') && r.Background is ImageBrush))
            throw new IOException("Decorating a message modified its text");
        void CheckCopy(string expected) {
            var data=new DataObject(DataFormats.UnicodeText,rich.Selection.Text);
            rich.RaiseEvent(new DataObjectCopyingEventArgs(data,false));
            if (!Equals(data.GetData(DataFormats.UnicodeText),expected))
                throw new IOException("Copy changed the selected text");
        }
        rich.SelectAll();
        CheckCopy(sample);
        var smile=p.Inlines.OfType<Run>().First(r=>r.Text=="😂");
        rich.Selection.Select(smile.ContentStart,smile.ContentEnd);
        CheckCopy("😂");
        rich.Selection.Select(p.ContentStart,p.ContentStart);
        var bitmap=new RenderTargetBitmap(440,h,96,96,PixelFormats.Pbgra32);
        bitmap.Render(surface);
        if(preview) {
            var encoder=new PngBitmapEncoder();
            encoder.Frames.Add(BitmapFrame.Create(bitmap));
            using var file=File.Create(Path.Combine(AppContext.BaseDirectory,"emoji-preview.png"));
            encoder.Save(file);
        }
        byte[] pixels=new byte[440*h*4];
        bitmap.CopyPixels(pixels,440*4,0);
        int colors=0;
        for(int i=0;i<pixels.Length;i+=4) if(pixels[i+2]-pixels[i]>80) colors++;
        if(colors<50) throw new IOException("Missing color pixels in message");
        body.Text="纯文字 ✔︎";
        if(body.Child is not TextBox { IsReadOnly:true, Text:"纯文字 ✔︎" })
            throw new IOException("Plain message did not return to normal text rendering");
        CheckMarkdown(body,surface,preview);
    }

    private static void CheckMarkdown(MessageBody body,Border surface,bool preview)
    {
        const string source="""
            ## 本轮进展 😂

            1. **已完成**，核对 `--mode` 的传参。
            2. *待核验* 与 [说明](https://example.invalid/a(b))。
               - 保留 call_id 和 #26 的编号
            > 重复投递前请核实回执。
            ---
            | 成员 | 结果 |
            | --- | ---: |
            | 甲 | **通过** |
            | 乙 | `a|b` |

            ```text
            **原样** --flag
            <script>0</script>
            ```
            ![示例](file:///never-open-this)
            """;
        body.Text=source;
        surface.InvalidateMeasure();
        surface.Measure(new Size(440,double.PositiveInfinity));
        int height=(int)Math.Ceiling(surface.DesiredSize.Height);
        surface.Arrange(new Rect(0,0,440,height));
        surface.UpdateLayout();
        if (body.Child is not RichTextBox { IsReadOnly:true, IsDocumentEnabled:false } rich ||
            body.ToolTip!=null || body.Text!=source || height<200 ||
            !rich.ContextMenu.Items.OfType<MenuItem>().Any(item=>item.Header?.ToString()=="复制原文"))
            throw new IOException("Markdown view missing. "+body.ToolTip);
        var doc=rich.Document;
        var paragraphs=doc.Blocks.OfType<Paragraph>().ToArray();
        var spans=paragraphs.SelectMany(p=>p.Inlines.OfType<Span>()).ToArray();
        var rendered=new TextRange(doc.ContentStart,doc.ContentEnd).Text;
        if (paragraphs[0].FontSize<=doc.FontSize ||
            !paragraphs[0].Inlines.OfType<Run>().Any(x=>x.Text=="😂" && x.Background is ImageBrush) ||
            !spans.Any(x=>x.FontWeight==FontWeights.Bold) || !spans.Any(x=>x.FontStyle==FontStyles.Italic) ||
            spans.Any(x=>x is Hyperlink) || !paragraphs.Any(p=>p.BorderThickness.Left>0) ||
            !paragraphs.Any(p=>p.BorderThickness.Bottom>0) || !rendered.Contains("•") ||
            !rendered.Contains("#26") || !rendered.Contains("说明") || !rendered.Contains("示例") ||
            rendered.Contains("file:///") || rendered.Contains("https:") || rendered.Contains("**已完成**") ||
            !rendered.Contains("**原样** --flag") || !rendered.Contains("<script>0</script>") ||
            doc.Blocks.OfType<Table>().Single().RowGroups[0].Rows.Count!=3 || !rendered.Contains("a|b"))
            throw new IOException("Unexpected Markdown formatting. "+rendered);
        void VerifyCopy(string expected) {
            var data=new DataObject(DataFormats.UnicodeText,rich.Selection.Text);
            rich.RaiseEvent(new DataObjectCopyingEventArgs(data,false));
            if (!Equals(data.GetData(DataFormats.UnicodeText),expected))
                throw new IOException("Copy lost original Markdown or selected text. "+data.GetData(DataFormats.UnicodeText));
        }
        rich.SelectAll();
        VerifyCopy(source);
        var strong=spans.First(x=>x.FontWeight==FontWeights.Bold);
        rich.Selection.Select(strong.ContentStart,strong.ContentEnd);
        VerifyCopy("已完成");
        rich.Selection.Select(strong.ContentStart,strong.ContentStart);
        if (preview) {
            var bitmap=new RenderTargetBitmap(440,height,96,96,PixelFormats.Pbgra32);
            bitmap.Render(surface);
            var encoder=new PngBitmapEncoder();
            encoder.Frames.Add(BitmapFrame.Create(bitmap));
            using var file=File.Create(Path.Combine(AppContext.BaseDirectory,"markdown-preview.png"));
            encoder.Save(file);
        }
        const string raw="--help #27 my_one_id * **未闭合\n>=4V\nX:\\folder\\*.txt";
        body.Text=raw;
        if (body.Child is not TextBox { Text:raw }) throw new IOException("Decorated plain syntax");
        body.PlainText=true;
        body.Text="**keep** `cmd`\n---";
        if (body.Child is not TextBox rawView || rawView.Text!=body.Text) throw new IOException("Plain view changed a command");
        body.PlainText=false;
        if (body.Child is not RichTextBox) throw new IOException("Recycled message did not restore formatting");
        body.Text="**观察 *斜体* 与 `**`**\n\\*示例\\*\n甲 | 乙\n--|--\n1 | 2";
        if (body.Child is not RichTextBox nested || nested.Document.Blocks.LastBlock is not Table)
            throw new IOException("Markdown table did not render");
        nested.SelectAll();
        if (!nested.Selection.Text.Contains("观察 斜体 与 **") || !nested.Selection.Text.Contains("*示例*"))
            throw new IOException("Nested styles or punctuation inside code were lost");
        body.Text+="\n【留题】班次 | 备选路线";
        if(body.Child is not RichTextBox tagged || tagged.Document.Blocks.LastBlock is not Paragraph ||
           tagged.Document.Blocks.OfType<Table>().Single().RowGroups[0].Rows.Count!=2)
            throw new IOException("Protocol marker became a table row");
    }

    private static async Task SeedSessions(string dir)
    {
        // This process is the off-screen smoke app. Child processes inherit isolated homes.
        Environment.SetEnvironmentVariable("USERPROFILE",dir);
        Environment.SetEnvironmentVariable("HOME",dir);
        Environment.SetEnvironmentVariable("CODEX_HOME",Path.Combine(dir,"codex"));
        var run=new ProcessStartInfo("node.exe") { UseShellExecute=false, CreateNoWindow=true, WorkingDirectory=dir };
        run.ArgumentList.Add("--input-type=module");
        run.ArgumentList.Add("-e");
        run.ArgumentList.Add("""
            import os from 'node:os';
            import fs from 'node:fs';
            import path from 'node:path';
            import {randomUUID} from 'node:crypto';
            import {DatabaseSync} from 'node:sqlite';
            const root=process.cwd(),id=randomUUID(),other=randomUUID();
            if(os.homedir()!==root) throw Error('Unisolated home');
            const cwd=path.join(root,'工程甲'),workspace=path.join(root,'工程乙');
            const log='.gemini/antigravity/brain/'+other+'/.system_generated/logs';
            for(const p of [cwd,workspace,log,'codex/sessions']) fs.mkdirSync(p,{recursive:true});
            const line=o=>JSON.stringify(o)+'\n';
            const extra=randomUUID();
            fs.writeFileSync('codex/session_index.jsonl',line({id,thread_name:'圆桌 · 会话选择器'})+
              line({id:extra,thread_name:'第三席 · 复核'}));
            for (const thread of [id,extra]) fs.writeFileSync('codex/sessions/rollout-test-'+thread+'.jsonl',
              line({type:'session_meta',payload:{id:thread,cwd}})+line({type:'event_msg',payload:{
                type:'task_complete',last_agent_message:thread===id?'航海日志编号为 YH-729。':'复核结束。'}}));
            fs.writeFileSync(log+'/transcript.jsonl',line({step_index:1,type:'PLANNER_RESPONSE',source:'MODEL',status:'DONE',content:'private'}));
            const db=new DatabaseSync('.gemini/antigravity/conversation_summaries.db');
            db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT,workspace_uris TEXT,title TEXT)');
            db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?)').run(other,workspace,'转发端 · 消息回执');
            db.close();
            """);
        using var seed=Process.Start(run)!;
        await seed.WaitForExitAsync();
        if(seed.ExitCode!=0) throw new IOException("Isolated session fixtures failed");
    }

    // Opt-in WPF dialog test. Only the smoke process's seeded sessions and
    // windows owned by this picker participate. No desktop input or round.send.
    private static async Task CheckMemberDialogs(CoreClient core)
    {
        var json=new JsonSerializerOptions {PropertyNameCaseInsensitive=true};
        var list=await core.SendAsync(new {op="round.list"});
        var sessions=list.GetProperty("items").Deserialize<RoundView.Session[]>(json)!;
        var a=sessions.Single(s=>s.Title.Contains("会话选择器"));
        var b=sessions.Single(s=>s.Title.Contains("第三席"));
        var c=sessions.Single(s=>s.Harness=="agy");
        var first=await core.SendAsync(new {op="round.create",title="一号桌",seats=new[]{a.Key,c.Key}});
        string Peer(JsonElement state)=>state.GetProperty("peer").GetString()!;
        bool draft=false;
        async Task<MemberWindow> Open(JsonElement state,string focus) {
            string peer=Peer(state);
            var refresh=await core.SendAsync(new {op="round.members.refresh",peer});
            var picker=new MemberWindow(core,peer,"测试桌",
                refresh.GetProperty("items").Deserialize<RoundView.Session[]>(json)!,
                state.GetProperty("selected").Deserialize<List<RoundView.Session>>(json)!,new(),
                refresh.GetProperty("book").Deserialize<MemberWindow.Catalog>(json)!,focus,_=>draft) {
                ShowInTaskbar=false,ShowActivated=false,WindowStartupLocation=WindowStartupLocation.Manual,
                Left=-10000,Top=-10000,Opacity=0
            };
            picker.Show();
            return picker;
        }
        async Task Change(MemberWindow picker,Button trigger,string expected,bool cancel=false) {
            string? preview=null;
            var observer=new System.Windows.Threading.DispatcherTimer {Interval=TimeSpan.FromMilliseconds(30)};
            observer.Tick+=(_,_)=>{
                var dialog=picker.OwnedWindows.Cast<Window>().SingleOrDefault(w=>w.IsVisible);
                if(dialog==null) return;
                observer.Stop();
                dialog.UpdateLayout();
                preview=string.Join("\n",Descendants<TextBlock>(dialog).Select(t=>t.Text));
                var confirm=Buttons(dialog).SingleOrDefault(x=>x.Content?.ToString()==
                    (trigger==picker.DeleteCard?"确认删除":"确认"));
                if(cancel || confirm==null || !preview.Contains(expected)) dialog.DialogResult=false;
                else Click(confirm);
            };
            observer.Start();
            try {
                Click(trigger);
                await WaitUntil(()=>picker.IsEnabled);
            } finally {observer.Stop();}
            if(preview==null || !preview.Contains(expected) || (!cancel && !picker.Changed))
                throw new IOException($"Unexpected contact review {expected}: {picker.Notice.Text} {preview}");
        }
        void Choose(MemberWindow picker,RoundView.Session session) {
            picker.Scope.SelectedIndex=2;
            picker.Query.Text=session.Id;
            if(picker.Rows.Items.Count!=1) throw new IOException("Session did not resolve by ID");
            picker.Rows.SelectedIndex=0;
        }
        var m=await Open(first,a.Key);
        try {
            m.Alias.Text="老船长";
            await Change(m,m.Invite,"老船长");
            Choose(m,c);
            m.Alias.Text="大副";
            await Change(m,m.Invite,"大副");
            Choose(m,a);
            m.Profile.IsExpanded=true;
            m.Nick.Text="航线负责人";
            await Change(m,m.Save,"航线负责人");
        } finally {m.Close();}
        var copy=await core.SendAsync(new {op="round.copy",peer=Peer(first),title="二号桌"});
        m=await Open(copy,a.Key);
        try {
            m.Alias.Text="舰长";
            await Change(m,m.Invite,"舰长");
            Choose(m,a);
            Click(m.Change);
            Choose(m,c);
            Click(m.Invite);
            await WaitUntil(()=>m.IsEnabled);
            if(!m.Notice.Text.Contains("已在席")) throw new IOException("Duplicate seat accepted: "+m.Notice.Text);
            Choose(m,b);
            draft=true;
            Click(m.Invite);
            await WaitUntil(()=>m.IsEnabled);
            draft=false;
            if(!m.Notice.Text.Contains("草稿")) throw new IOException("Unsent draft did not block replacement");
            await Change(m,m.Invite,"一号桌");
            if(m.Book.Cards.Single().Key!=b.Key) throw new IOException("Replacement failed: "+m.Notice.Text);
        } finally {m.Close();}
        first=await core.SendAsync(new {op="round.open",peer=Peer(first)});
        m=await Open(first,b.Key);
        try {
            if(!m.FormerInfo.Text.Contains(a.Id) || m.Alias.Text!="老船长") throw new IOException("Missing original seat");
            m.Profile.IsExpanded=true;
            await Change(m,m.DeleteCard,"二号桌",true);
            if(m.Changed || m.Book.Cards.Length!=1) throw new IOException("Cancel removed an identity");
            await Change(m,m.DeleteCard,"保留各桌当前称呼");
            if(m.Scope.SelectedIndex!=0 || m.Rows.Items.Count!=0)
                throw new IOException("Deleting the last contact exposed the native session list");
            Choose(m,b);
            if(m.Book.Cards.Length!=0 || m.Alias.Text!="老船长" || m.IdentityDetails.Text.Contains("航线负责人") ||
               m.DeleteCard.Visibility!=Visibility.Collapsed || m.Profile.Header.ToString()!="转为正式联系人")
                throw new IOException("Stale contact after deletion: "+m.Notice.Text);
            m.Query.Clear();
            m.Phrase.Text="航海日志编号为 YH-729";
            Click(m.FindPhrase);
            await WaitUntil(()=>m.IsEnabled);
            if(m.Rows.Items.Count!=1) throw new IOException("Unexpected public phrase matches: "+m.HitSummary.Text);
            m.Rows.SelectedIndex=0;
            if(!m.IdentityDetails.Text.Contains(a.Id)) throw new IOException("Original log assigned to successor");
        } finally {m.Close();}
        var reopened=await core.SendAsync(new {op="round.open",peer=Peer(copy)});
        var seats=reopened.GetProperty("selected").Deserialize<RoundView.Session[]>(json)!;
        if(seats.Length!=2 || seats[0].Key!=b.Key || seats[0].Label!="舰长" || seats[1].Label!="大副")
            throw new IOException("Another table lost its local names");
        Console.WriteLine("Isolated contact dialogs: alias, promotion, copy, conflicts, rebind, cancel, delete, lookup OK");
    }

    // Start the actual core with the Explorer failure case, without reading HKCU
    // or launching anything from the simulated npm installation.
    private static async Task CheckMissingCodexEnvironment(string dir)
    {
        var home=Path.Combine(dir,"codex");
        var exe=Path.Combine(dir,@"node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe");
        foreach(var file in new[]{exe,Path.Combine(dir,@"bin\codex.cmd"),Path.Combine(dir,@"node_modules\.bin\codex.cmd"),
            Path.Combine(dir,@"node_modules\@openai\codex\package.json")}) {
            Directory.CreateDirectory(Path.GetDirectoryName(file)!);
            File.WriteAllText(file,"fixture");
        }
        var before=new[]{"PATH","APPDATA","LOCALAPPDATA","CODEX_HOME"}.ToDictionary(k=>k,k=>Environment.GetEnvironmentVariable(k));
        try {
            var nodeDir=before["PATH"]!.Split(Path.PathSeparator).Select(p=>p.Trim('"'))
                .First(p=>Path.IsPathFullyQualified(p) && File.Exists(Path.Combine(p,"node.exe")));
            Environment.SetEnvironmentVariable("PATH",nodeDir);
            Environment.SetEnvironmentVariable("APPDATA",dir);
            Environment.SetEnvironmentVariable("LOCALAPPDATA",dir);
            Environment.SetEnvironmentVariable("CODEX_HOME",null);
            await using var client=new CoreClient(Path.Combine(dir,"missing-env"),()=>home);
            await client.SendAsync(new {op="hello"});
            var access=await client.SendAsync(new {op="access.status"});
            var list=await client.SendAsync(new {op="round.list"});
            if(access.GetProperty("codexHome").GetString()!=home || access.GetProperty("codex").GetString()!=exe ||
                !access.GetProperty("codexIndex").GetBoolean() || !client.CodexHomeNotice.Contains("CODEX_HOME") ||
                list.GetProperty("items").EnumerateArray().Count(x=>x.GetProperty("harness").GetString()=="codex")!=2 ||
                Environment.GetEnvironmentVariable("CODEX_HOME")!=null)
                throw new IOException("Codex executable, access page and round seats must share the recovered home");
            Console.WriteLine("Isolated Codex user home without inherited CLI path or CODEX_HOME OK");
        } finally {
            foreach(var pair in before) Environment.SetEnvironmentVariable(pair.Key,pair.Value);
        }
    }

    private static async Task CheckDirectory(MainWindow win,bool preview)
    {
        var chat=win.Chat;
        Click(chat.AddressBook);
        await WaitUntil(()=>!chat.Busy);
        if(chat.BookPage.Visibility!=Visibility.Visible || chat.MessageList.Visibility!=Visibility.Collapsed ||
           chat.MessageBodyPanel.Visibility!=Visibility.Collapsed || win.Round.Visibility!=Visibility.Collapsed ||
           chat.BookFirst.Visibility!=Visibility.Visible || chat.BookRows.Items.Count!=0 || win.Title!="通讯录 · YuanTable")
            throw new IOException("Empty address book must open without a table: "+chat.BookNotice.Text);
        if(preview) Capture(win,"contacts-empty.png",916,686);
        if(Environment.GetEnvironmentVariable("YUANTABLE_CHECK_MEMBER_DIALOGS")=="1") {
            // Drive only this isolated window and its owned WPF dialogs.
            new WindowInteropHelper(win).EnsureHandle();
            async Task Manage(Button trigger,string? title,string? name,int expected,bool cancel=false)
            {
                bool entered=false,reviewed=false;
                Exception? failure=null;
                var observer=new System.Windows.Threading.DispatcherTimer {Interval=TimeSpan.FromMilliseconds(30)};
                var elapsed=Stopwatch.StartNew();
                observer.Tick+=(_,_)=>{
                    var child=win.OwnedWindows.Cast<Window>().FirstOrDefault(w=>w.IsVisible);
                    if(child==null) return;
                    var picker=child as MemberWindow;
                    var dialog=picker==null?child:picker.OwnedWindows.Cast<Window>().FirstOrDefault(w=>w.IsVisible);
                    try {
                        if(failure!=null || elapsed.Elapsed.TotalSeconds>=7) throw new IOException("Picker did not finish");
                        if(dialog!=null) {
                            dialog.UpdateLayout();
                            var text=string.Join(" ",Descendants<TextBlock>(dialog).Select(t=>t.Text));
                            if(trigger==chat.BookDelete?!text.Contains("历史发言"):!text.Contains(name!))
                                throw new IOException("Incorrect contact preview: "+text);
                            reviewed=true;
                            Click(Buttons(dialog).Single(b=>b.Content?.ToString()==(trigger==chat.BookDelete?"确认删除":"确认")));
                        } else if(picker!=null && picker.IsEnabled) {
                            if(entered) throw new IOException("Contact change failed: "+picker.Notice.Text);
                            entered=true;
                            if(picker.Scope.Visibility==Visibility.Visible || picker.DirectPanel.Visibility==Visibility.Visible ||
                                picker.Rows.Items.Count!=expected) throw new IOException("Unexpected candidates");
                            if(cancel) { picker.DialogResult=false; return; }
                            if(title!=null) {
                                picker.Query.Text=title;
                                if(picker.Rows.Items.Count!=1) throw new IOException("Native title filter failed");
                                picker.Rows.SelectedIndex=0;
                            }
                            if(picker.AliasPanel.Visibility==Visibility.Visible || picker.HistoryPanel.Visibility==Visibility.Visible)
                                throw new IOException("Picker exposed table actions");
                            if(trigger==chat.BookRebind) Click(picker.Invite);
                            else {
                                if(!picker.Profile.IsExpanded || picker.SeatActions.Visibility==Visibility.Visible)
                                    throw new IOException("Missing contact form");
                                picker.Nick.Text=name!;
                                picker.Role.Text="界面体验";
                                Click(picker.Save);
                            }
                        }
                    } catch(Exception ex) {
                        failure??=ex;
                        if(dialog!=null) dialog.DialogResult=false;
                        else if(picker?.IsEnabled==true) picker.DialogResult=false;
                    }
                };
                observer.Start();
                try { Click(trigger); await WaitUntil(()=>!chat.Busy); }
                finally { observer.Stop(); }
                if(failure!=null) throw failure;
                if((!entered && trigger!=chat.BookDelete) || reviewed==cancel)
                    throw new IOException("Missing directory confirmation: "+chat.BookNotice.Text);
            }
            await Manage(chat.BookFirst,"会话选择器","林航",3);
            var oldId=chat.BookId.Text;
            if(chat.BookName.Text!="林航" || chat.BookDetail.Visibility!=Visibility.Visible || oldId=="")
                throw new IOException("Added contact did not open its details");
            await Manage(chat.BookAdd,"转发端","顾遥",2);
            if(chat.BookName.Text!="顾遥" || chat.BookRows.Items.Count!=2) throw new IOException("Wrong selection after add");
            if(preview) Capture(win,"contact-details.png",916,686);
            chat.BookSearch.Text="不存在的名字";
            if(chat.BookRows.Items.Count!=0 || chat.BookDetail.Visibility==Visibility.Visible)
                throw new IOException("Filter retained stale details");
            chat.BookSearch.Text=oldId;
            if(chat.BookName.Text!="林航" || chat.BookRows.Items.Count!=1) throw new IOException("Contact ID search failed");
            await Manage(chat.BookEdit,null,"林舟",3);
            await Manage(chat.BookRebind,null,null,1,true);
            if(chat.BookId.Text!=oldId || chat.BookName.Text!="林舟") throw new IOException("Cancelled rebind changed contact");
            await Manage(chat.BookRebind,"第三席","林舟",1);
            Click(chat.BookRefresh);
            await WaitUntil(()=>!chat.Busy);
            if(chat.BookId.Text==oldId || !chat.BookPrevious.Text.Contains(oldId) || chat.BookName.Text!="林舟" ||
                !chat.BookTitle.Text.Contains("第三席")) throw new IOException("Rebind did not preserve contact history");
            await Manage(chat.BookDelete,null,null,0);
            await Manage(chat.BookDelete,null,null,0);
            if(chat.BookRows.Items.Count!=0 || chat.BookFirst.Visibility!=Visibility.Visible)
                throw new IOException("Last deletion should return to the empty address book");
            Console.WriteLine("Standalone directory: add, select, filter, edit, cancel, rebind, refresh and delete OK");
        }
        Click(chat.Messages);
        if(chat.BookPage.Visibility!=Visibility.Collapsed || chat.MessageList.Visibility!=Visibility.Visible ||
            chat.Entries.Items.Count!=0) throw new IOException("Managing contacts changed the table list");
    }

    public static async Task RunAsync(string dir, bool preview)
    {
        if(Environment.GetEnvironmentVariable("YUANTABLE_CHECK_CHROME")=="1") await CheckWindowChromeAsync();
        await SeedSessions(dir);
        await CheckMissingCodexEnvironment(dir);
        await MainWindow.CheckTrayAsync(Path.Combine(dir,"tray"));
        CheckMessageBody(preview);
        var checkDir=Path.Combine(dir,"access-check");
        await using(var probe=new CoreClient(checkDir)) {
            await probe.SendAsync(new {op="hello"});
            var local=await probe.SendAsync(new {op="access.status"});
            if(!local.GetProperty("codexIndex").GetBoolean() || !local.GetProperty("agyIndex").GetBoolean() ||
                local.GetProperty("installed").GetBoolean() || local.GetProperty("canEnable").GetBoolean() ||
                File.Exists(local.GetProperty("settingsFile").GetString()) || Directory.Exists(Path.Combine(dir,".gemini","config")))
                throw new IOException("Local inspection must not install a component or change any paths");
            if(Environment.GetEnvironmentVariable("YUANTABLE_CHECK_MEMBER_DIALOGS")=="1")
                await CheckMemberDialogs(probe);
        }
        await AccessSmoke.RunAsync();
        var win = new MainWindow();
        void CheckTitle(string page)
        {
            if(win.Title!=page+" · YuanTable") throw new IOException($"Expected {page} in window title, got {win.Title}");
        }
        try
        {
            await win.StartAsync(dir);
            if (!win.Demo.IsEnabled) throw new IOException(win.Note.Text);
            var chat=win.Chat;
            CheckTitle("消息");
            if(chat.Examples.Visibility!=Visibility.Collapsed || chat.ResumeTable.Visibility!=Visibility.Collapsed)
                throw new IOException("New users should start with a real table, without demos or a stale shortcut");
            if (preview) Capture(win,"welcome-preview.png");
            await CheckDirectory(win,preview || Environment.GetEnvironmentVariable("YUANTABLE_CHECK_DIRECTORY_LAYOUT")=="1");
            CheckTitle("消息");
            Click(chat.StartRound);
            var round=win.Round;
            await WaitUntil(()=>!round.Busy && round.Sessions.Items.Count==3 && round.EngineFilter.Items.Count==6);
            CheckTitle("新建圆桌");
            if(chat.Entries.Items.Count!=0) throw new IOException("Selecting seats created a table");
            round.EngineFilter.SelectedIndex=1;
            if(round.Sessions.Items.Count!=2) throw new IOException("Engine filter failed");
            round.Search.Text="会话选择器";
            round.Sessions.SelectedIndex=0;
            round.EngineFilter.SelectedIndex=2;
            round.Search.Text="转发端";
            round.Sessions.SelectedIndex=0;
            await WaitUntil(()=>!round.Busy && round.Title.Text=="已选 2 席" && round.Sub.Text.Contains("全桌参与"));
            round.EngineFilter.SelectedIndex=1;
            round.Search.Text="第三席";
            round.Sessions.SelectedItems.Add(round.Sessions.Items[0]);
            await WaitUntil(()=>!round.Busy && round.Order.Items.Count==3 && round.Title.Text=="已选 3 席");
            round.EngineFilter.SelectedIndex=3;
            if(round.Sessions.Items.Count!=0 || round.Order.Items.Count!=3 || !round.NoSessions.Text.Contains("尚未接入"))
                throw new IOException("Unavailable engine exposed or selection lost");
            round.EngineFilter.SelectedIndex=0;
            round.Search.Clear();
            if(round.Sessions.SelectedItems.Count!=3) throw new IOException("Filtered seats lost");
            if(round.SaveTable.IsEnabled) throw new IOException("Missing table title accepted");
            if(Grid.GetColumn(round.SeatsFrame)!=1 || round.PickerFrame.Visibility!=Visibility.Visible ||
               round.Empty.Visibility!=Visibility.Collapsed) throw new IOException("Seat picker and order must not compete for space");
            round.DeskName.Text="工程讨论";
            if(preview) Capture(win,"new-table.png",910);
            Click(round.SaveTable);
            await WaitUntil(()=>!round.Busy && round.Title.Text=="工程讨论");
            CheckTitle("工程讨论 · 闲聊");
            await WaitUntil(()=>round.DeskList.Items.Count==1);
            CheckShelfBackground(round);
            if(round.AutoOrder.IsChecked!=true || round.TotalLimit.Text!="30" || round.SeatLimit.Text!="30" ||
               round.RoundLimit.SelectedIndex!=2 || round.ParticipationText.Text!="全桌参与" ||
               round.Shelf.Visibility!=Visibility.Visible ||
               round.SeatsFrame.Visibility!=Visibility.Collapsed || round.PickerFrame.Visibility!=Visibility.Collapsed ||
               round.AgendaDetails.Visibility!=Visibility.Collapsed || round.DeskTools.Visibility!=Visibility.Visible)
                throw new IOException("Expected automatic chat with visible messages and folded settings");
            foreach(var text in new[]{"这句留在闲聊","下一条也不上桌"}) {
                round.Draft.Text=text;
                Click(round.Preview);
                await WaitUntil(()=>!round.Busy);
            }
            if(round.StagedMessages.Items.Count!=2 || round.ChatHold.Visibility!=Visibility.Visible || round.Feed.Items.Count!=0 ||
               round.Draft.Text!="" || round.Review.Visibility==Visibility.Visible || round.Active)
                throw new IOException("Private staged chat leaked or generated a preview");
            await WaitUntil(()=>Keyboard.Modifiers==ModifierKeys.None);
            round.CheckInputAndSearch(width=>ArrangeRoom(win,width));
            round.CheckWritingArea(width=>ArrangeRoom(win,width));
            if(preview) {
                Click(round.ShowBulletin);
                Capture(win,"ux-bulletin.png",1280,800);
                Click(round.SettingsToggle);
            }
            CheckStagedChat(win);
            // Stop before round.send. These two isolated Codex transcripts can be
            // previewed offline, but the smoke suite may never invoke an engine.
            round.Sequence.Text="1 3";
            if(!await round.PrepareInput(true) || round.Review.Visibility==Visibility.Visible ||
               round.Active || round.Feed.Items.Count!=0 || round.StagedMessages.Items.Count!=2 ||
               !round.SendNotice.Text.Contains("自动转发") || !round.SendNotice.Text.Contains("只读接续"))
                throw new IOException("Chat should be ready after one hold, with both bubbles still private: "+round.Status.Text);
            async Task CheckDecisionPreview(string body)
            {
                var before=(round.Sequence.Text,round.Closing.IsChecked,round.AutoOrder.IsChecked,round.Draft.Text,
                    round.StagedMessages.Items.Count,round.Feed.Items.Count);
                if(round.Announce.Visibility!=Visibility.Visible || !round.Announce.IsEnabled)
                    throw new IOException("Missing decision action on a populated composer");
                Click(round.Announce);
                await WaitUntil(()=>!round.Busy);
                if(round.Active || round.Review.Visibility!=Visibility.Visible || !round.ReviewTitle.Text.Contains("2 席各回应一次") ||
                   !round.Details.Text.Contains(body) || !round.Details.Text.Contains("不转发彼此的回应"))
                    throw new IOException("Decision must preview two distinct seats before delivery: "+round.Status.Text);
                Click(Buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
                if(round.Review.Visibility==Visibility.Visible || round.Active ||
                   before!=(round.Sequence.Text,round.Closing.IsChecked,round.AutoOrder.IsChecked,round.Draft.Text,
                    round.StagedMessages.Items.Count,round.Feed.Items.Count))
                    throw new IOException("Cancelling a decision preview changed input, order or history");
            }
            await CheckDecisionPreview("改过的第一条");
            Click(round.ResetOrder);
            if(preview) Capture(win,"staged-chat.png",1120);
            Click(round.TopicMode);
            await WaitUntil(()=>!round.Busy);
            CheckTitle("工程讨论 · 议题");
            if(round.StagedPane.Visibility==Visibility.Visible || round.Empty.Visibility!=Visibility.Visible || round.Draft.Text!="")
                throw new IOException("Topic inherited an unsent chat");
            Click(round.SettingsToggle);
            if(round.SeatsFrame.Visibility!=Visibility.Visible) throw new IOException("Missing desk settings");
            CheckDividers(win);
            if(round.AutoOrder.IsChecked!=true || round.ManualSequence.Visibility!=Visibility.Collapsed ||
               round.AgendaDetails.Visibility!=Visibility.Collapsed || round.Sequence.Text!="1 2 3" ||
               round.HeaderBudget.Text.Contains("上限") || round.Sub.Text.Contains("先发"))
                throw new IOException("Topic should start with a compact automatic roster");
            Click(Buttons(round.Order).Where(b=>b.Content?.ToString()=="跳过").ElementAt(1));
            ArrangeRoom(win,916);
            if(round.Sequence.Text!="1 3" || round.ParticipationText.Text!="已选 2/3 席")
                throw new IOException("Participation not updated after exclusion: "+round.ParticipationText.Text);
            if(preview) Capture(win,"auto-participants.png",916,686);
            Click(Buttons(round.Order).Single(b=>b.Content?.ToString()=="加入"));
            ArrangeRoom(win,1140);
            if(round.ParticipationText.Text!="全桌参与" || round.Sequence.Text!="1 3 2")
                throw new IOException("Restoring an individual participant lost the selection");
            Click(round.ResetOrder);
            Click(round.AgendaToggle);
            if(round.AgendaDetails.Visibility!=Visibility.Visible || round.ManualSequence.Visibility!=Visibility.Collapsed)
                throw new IOException("Automatic mode should not ask for an order");
            round.TotalLimit.Text="7";
            round.SeatLimit.Text="3";
            round.RoundLimit.SelectedIndex=0;
            round.PauseEach.IsChecked=true;
            round.AutoOrder.IsChecked=true;
            if(round.TotalLimit.Text!="7" || round.SeatLimit.Text!="3" || round.RoundLimit.SelectedIndex!=0)
                throw new IOException("Changing strategies widened a custom budget");
            Click(round.ResetLimits);
            if(round.TotalLimit.Text!="30" || round.SeatLimit.Text!="30" || round.RoundLimit.SelectedIndex!=2 ||
               round.Sequence.Text!="1 2 3") throw new IOException("Reset affected the wrong settings");
            if(preview) Capture(win,"auto-advanced.png",1140);
            round.FixedOrder.IsChecked=true;
            Click(round.ResetOrder);
            if(round.ManualSequence.Visibility!=Visibility.Visible || round.TotalLimit.Text!="4" || round.SeatLimit.Text!="2")
                throw new IOException($"Manual controls lost their original defaults: {round.ManualSequence.Visibility} {round.TotalLimit.Text}/{round.SeatLimit.Text}");
            if(preview) Capture(win,"topic-settings.png",1140);
            Click(round.AgendaToggle);
            round.Draft.Text="讨论消息回执需要哪些字段。请圆桌先提案，转发端补充，再由圆桌回应。";
            Click(round.ArrangeSeats);
            void MoveFirstDown()
            {
                // The smoke window is never shown. Lay out its content, including
                // regenerated order buttons, independently of optional screenshots.
                var root=(FrameworkElement)win.Content;
                root.Measure(new Size(1050,770));
                root.Arrange(new Rect(0,0,1050,770));
                root.UpdateLayout();
                Click(Buttons(round.Order).First(b=>b.Content?.ToString()=="↓"));
            }
            MoveFirstDown();
            await WaitUntil(()=>!round.Busy && round.Sub.Text.StartsWith("共 4 次　Antigravity"));
            if(string.IsNullOrEmpty(round.Draft.Text)) throw new IOException("Draft lost after reordering");
            MoveFirstDown();
            await WaitUntil(()=>!round.Busy && round.Sub.Text.StartsWith("共 4 次　Codex 1"));
            Click(round.ArrangeSeats);
            if(preview) Capture(win,"round-preview.png",910);
            if(round.Preview.IsEnabled) {
                Click(round.Preview);
                await WaitUntil(()=>!round.Busy && round.Status.Text.Contains("Sidecar"));
            }
            if(round.Active || round.Review.Visibility==Visibility.Visible) throw new IOException("Unexpected native delivery");
            var ordered=round.Sessions.Items.Cast<RoundView.Session>().OrderBy(s=>s.Title.Contains("会话选择器")?0:s.Harness=="agy"?1:2).ToArray();
            Click(Buttons(round.Order).Where(b=>b.Content?.ToString()=="跳过").ElementAt(1));
            if(round.Sequence.Text!="1 3 1" || round.Closing.IsChecked!=true) throw new IOException("Skip lost the order");
            await CheckDecisionPreview(round.Draft.Text);
            Click(Buttons(round.Order).First(b=>b.Content?.ToString()=="点名"));
            if(round.Sequence.Text!="1" || round.Closing.IsChecked==true || round.PauseEach.IsChecked!=true)
                throw new IOException("Mention must switch to a single dynamic turn");
            round.FixedOrder.IsChecked=true;
            if(!round.RoundLimit.IsEnabled || round.RoundLimit.SelectedIndex!=0 ||
               !round.RoundLimit.Items.Cast<string>().SequenceEqual(new[]{"10 分钟","30 分钟","60 分钟","不限整轮"}))
                throw new IOException("Missing round duration choices or default");
            round.RoundLimit.SelectedIndex=1;
            if(!round.TopicSend.IsEnabled || !await round.PrepareInput(true) ||
               round.Review.Visibility==Visibility.Visible || round.Feed.Items.Count!=0)
                throw new IOException("A normal topic should proceed without opening a second confirmation.");
            Click(round.Preview);
            await WaitUntil(()=>!round.Busy && round.Review.Visibility==Visibility.Visible);
            if(round.Toolbar.IsEnabled || round.Body.IsEnabled || !round.Review.IsEnabled)
                throw new IOException("Preview must disable commands underneath it");
            if(!round.ReviewTitle.Text.Contains("1 次") || round.Details.Text.Contains("转发端 · 消息回执") ||
               !round.Details.Text.Contains("整轮 30 分钟"))
                throw new IOException("Unexpected recipient or fixed round duration");
            Click(Buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
            Click(round.ResetOrder);
            Click(round.AgendaToggle);
            if(round.AgendaDetails.Visibility!=Visibility.Visible) throw new IOException("Missing agenda settings");
            round.PauseEach.IsChecked=true;
            if(round.RoundLimit.SelectedIndex!=1) throw new IOException("Timing lost on order change");
            round.RoundLimit.SelectedIndex=3;
            if(!round.Sub.Text.StartsWith("本次只发给") || round.TopicSend.Content.ToString()!="发给下一席" ||
               round.Preview.Content.ToString()!="预览")
                throw new IOException("Dynamic preview did not update");
            Click(round.Preview);
            await WaitUntil(()=>!round.Busy && round.Review.Visibility==Visibility.Visible);
            if(!round.ReviewTitle.Text.Contains("1 次") || !round.Details.Text.Contains("动态顺序") ||
               !round.Details.Text.Contains("不限整轮") || !round.Details.Text.Contains("每次发言最多等待十分钟") ||
               round.Details.Text.Contains("转发端 · 消息回执") || round.Details.Text.Contains("第三席 · 复核"))
                throw new IOException("Dynamic confirmation must only authorize the next seat");
            if(preview) Capture(win,"dynamic-preview.png",910);
            if(round.Discussion.Visibility!=Visibility.Visible || round.Details.Visibility!=Visibility.Collapsed)
                throw new IOException("Expected a grouped review");
            Click(round.ReviewFormat);
            if(round.Details.Visibility!=Visibility.Visible || round.Discussion.Visibility!=Visibility.Collapsed ||
               !round.Details.Text.Contains("动态顺序")) throw new IOException("Full delivery text not accessible");
            Click(round.ReviewFormat);
            Click(Buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
            var agendaBefore=(round.Draft.Text,round.Sequence.Text,round.PauseEach.IsChecked,round.RoundLimit.SelectedIndex,
                round.TotalLimit.Text,round.SeatLimit.Text,round.History.SelectedIndex,round.Closing.IsChecked);
            Click(round.More);
            Click(round.Observe);
            await WaitUntil(()=>!round.Busy);
            if(round.Review.Visibility!=Visibility.Visible || round.Toolbar.IsEnabled || round.Body.IsEnabled ||
               !round.ReviewTitle.Text.Contains("暂不安排下一席") || round.Confirm.Visibility!=Visibility.Collapsed ||
               !round.Details.IsReadOnly || round.Details.Text.Contains(round.Draft.Text))
                throw new IOException("Observer on a new table must be local and read-only. "+round.Status.Text);
            Click(Buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
            round.ShowObservation(JsonSerializer.SerializeToElement(new {
                seat="Codex 2",task="寻找反例",materials=new[]{2,5},reason="同一前提遭到反复质疑。",
                stop=false,signals=2,calls=4,invalid=1,summary="上轮公开留题命中"}));
            if(!round.ReviewTitle.Text.Contains("Codex 2") || round.Confirm.Visibility!=Visibility.Collapsed ||
               round.Details.Visibility!=Visibility.Visible || round.Discussion.Visibility!=Visibility.Collapsed ||
               new[]{"寻找反例","#2、#5","反复质疑","4 条公开发言","2 条带可用标记","1 个无效或无法核实的标记","上轮公开留题命中",
                   "只参考本桌相邻两轮的公开线索","参考编号不改变实际补收范围","不会调用模型或发送消息"}
                   .Any(part=>!round.Details.Text.Contains(part))) throw new IOException("Incomplete observation");
            if(preview) Capture(win,"observe-preview.png",910);
            Click(Buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
            Click(round.More);
            if(round.Active || round.Feed.Items.Count!=0 || agendaBefore!=(round.Draft.Text,round.Sequence.Text,
               round.PauseEach.IsChecked,round.RoundLimit.SelectedIndex,round.TotalLimit.Text,round.SeatLimit.Text,
               round.History.SelectedIndex,round.Closing.IsChecked)) throw new IOException("Observer changed the table or draft");
            round.FixedOrder.IsChecked=true;
            round.RoundLimit.SelectedIndex=0;
            if(!round.Sub.Text.StartsWith("共 4 次")) throw new IOException("Fixed order was lost");
            round.SeatLimit.Text="1";
            Click(round.Preview);
            await WaitUntil(()=>!round.Busy && round.Status.Text.Contains("单席上限"));
            round.SeatLimit.Text="2";
            foreach(var route in new[]{"queue","exec"}) {
                var data=JsonSerializer.SerializeToElement(new {calls=4,mode="topic",title="工程讨论",token="preview-only",
                    order=ordered.Append(ordered[0]).Select(x=>x.Key).ToArray(),close=true,pauseEach=false,continuing=false,
                    budget=new {limit=int.Parse(round.TotalLimit.Text),used=0,perSeat=2,counts=new {}},
                    targets=ordered
                    .Select((s,i)=>new {key=s.Key,route=i==1?"sidecar":i==2?route:"exec",
                        label=i==1?"Antigravity App":"Codex "+(i==0?1:2),
                        deferred=Array.Empty<int>(),materials=new[]{new {number=1,来源="用户",正文=new[]{"甲方材料","乙方材料","丙方材料"}[i]}}}).ToArray()});
                // Missing scope fingerprints or a switch to the native queue must
                // retain review even when the primary send button was used.
                if(round.PrepareDiscussion(data,null,true) || round.Review.Visibility!=Visibility.Visible)
                    throw new IOException("Unverified discussion scope skipped review.");
                string details=round.Details.Text, action=round.Confirm.Content.ToString()!;
                if(!details.Contains("工程讨论") || !details.Contains("甲方材料") || !details.Contains("乙方材料") ||
                   !details.Contains("丙方材料") || !round.ReviewTitle.Text.Contains("4 次") || !details.Contains("十分钟") ||
                   (route=="queue" ? !details.Contains("无法强制只读") || !details.Contains("无法撤回") || !action.Contains("以原权限排队")
                                   : !details.Contains("只读沙箱") || action.Contains("排队")))
                    throw new IOException("Incorrect delivery consent: "+route);
                if(preview) Capture(win,"delivery-"+route+".png",910);
                Click(Buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
            }
            round.AutoOrder.IsChecked=true;
            if(round.TotalLimit.Text!="4" || round.SeatLimit.Text!="2" ||
               round.Sequence.Text!="1 2 3" || round.Closing.IsChecked==true || round.Closing.Visibility!=Visibility.Collapsed ||
               round.TopicSend.Content.ToString()!="自动接话") throw new IOException("Unexpected automatic roster");
            Click(Buttons(round.Order).Where(b=>b.Content?.ToString()=="跳过").ElementAt(1));
            if(round.Sequence.Text!="1 3") throw new IOException("Excluded seat retained in automatic roster");
            round.History.SelectedItem="本次输入和引用";
            if(round.Preview.IsEnabled || !round.Tip.Text.Contains("不能自动接话"))
                throw new IOException("Automatic delivery must respect selected-only history");
            round.History.SelectedItem="只发本轮";
            round.Sequence.Text="3 1 3";
            if(!round.Sub.Text.Contains("不能重复")) throw new IOException("Duplicate automatic seats were accepted");
            round.Sequence.Text="3 1";
            round.RoundLimit.SelectedIndex=1;
            if(!await round.PrepareInput(true) || round.Review.Visibility==Visibility.Visible ||
               !round.SendNotice.Text.Contains("Codex 2、Codex 1") || round.SendNotice.Text.Contains("Antigravity"))
                throw new IOException("Automatic send notice must reflect the actual subset.");
            Click(round.Preview);
            await WaitUntil(()=>!round.Busy);
            if(round.Review.Visibility!=Visibility.Visible || round.Discussion.Visibility!=Visibility.Visible ||
               !round.ReviewTitle.Text.Contains("最多 4 次") || !round.Confirm.Content.ToString()!.Contains("自动接话") ||
               new[]{"Codex 1 先发","Codex 2","近期开场","每席最多 2 次","整轮 30 分钟","自动转发","提前停止","重新确认"}
                   .Any(part=>!round.Details.Text.Contains(part)) ||
               new[]{"Antigravity","固定顺序","第 2 次","转发端 · 消息回执"}.Any(round.Details.Text.Contains))
                throw new IOException("Automatic preview does not match the eligible seats and budget. "+round.Status.Text);
            if(preview) Capture(win,"auto-preview.png",910);
            Click(Buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
            foreach(var tab in new[]{round.ChatMode,round.ExecuteMode,round.TopicMode}) {
                Click(tab);
                await WaitUntil(()=>!round.Busy);
                if((round.StagedPane.Visibility==Visibility.Visible)!=(tab==round.ChatMode) ||
                   (round.Empty.Visibility==Visibility.Visible)==(tab==round.ChatMode))
                    throw new IOException("Staged messages or empty state followed the wrong mode");
            }
            if(round.AutoOrder.IsChecked!=true || round.Sequence.Text!="3 1" || round.History.SelectedItem?.ToString()!="只发本轮" ||
               round.Closing.IsChecked==true || round.RoundLimit.SelectedIndex!=1 || round.Draft.Text!=agendaBefore.Item1 ||
               round.Active || round.Feed.Items.Count!=0) throw new IOException("Mode change modified the automatic draft");
            Click(round.More);
            Click(round.Rename);
            round.DeskName.Text="程序架构";
            Click(round.SaveTable);
            await WaitUntil(()=>!round.Busy && round.Title.Text=="程序架构");
            CheckTitle("程序架构 · 议题");
            if(round.AutoOrder.IsChecked!=true || round.Sequence.Text!="3 1" || round.Draft.Text!=agendaBefore.Item1)
                throw new IOException("Automatic draft lost on rename");
            // Rename rebuilds Order.ItemsSource. Generate its templates even on
            // the offscreen window before looking for the new seat buttons.
            ArrangeRoom(win,916);
            Click(Buttons(round.Order).First(b=>b.Content?.ToString()=="点名"));
            if(round.PauseEach.IsChecked!=true || round.AutoOrder.IsChecked==true || round.Sequence.Text!="1" ||
               round.Closing.Visibility!=Visibility.Visible) throw new IOException("Mention retained automatic delivery");
            if(!await round.PrepareInput(true) || !round.SendNotice.Text.Contains("仅发给 Codex 1"))
                throw new IOException("Direct mention must be scoped to one original session.");
            Click(round.Preview);
            await WaitUntil(()=>!round.Busy);
            if(round.Review.Visibility!=Visibility.Visible || !round.ReviewTitle.Text.Contains("1 次") ||
               round.Confirm.Content.ToString()!.Contains("自动接话") || round.Details.Text.Contains("Codex 2"))
                throw new IOException("Mention should preview one seat without automatic consent");
            Click(Buttons(round.Review).First(b=>b.Content?.ToString()=="返回"));
            round.FixedOrder.IsChecked=true;
            Click(round.ResetOrder);
            Click(round.More);
            Click(round.Copy);
            round.DeskName.Text="取消这张桌";
            Click(round.CancelName);
            Click(round.More);
            Click(round.Copy);
            round.DeskName.Text="交互设计";
            if(preview) Capture(win,"copy-table.png",910);
            Click(round.SaveTable);
            await WaitUntil(()=>!round.Busy && round.Title.Text=="交互设计");
            ArrangeRoom(win,1280);
            if(Math.Abs(round.SideColumn.ActualWidth-248)>1) throw new IOException("Widths did not follow the user to the copied table");
            if(round.Draft.Text!="" || round.Order.Items.Count!=3 || round.Feed.Items.Count!=0 || round.Review.Visibility==Visibility.Visible)
                throw new IOException("Unexpected state copied");
            round.Draft.Text="设计草稿";
            Click(round.Rail.Messages);
            await WaitUntil(()=>!chat.Busy && chat.Entries.Items.Count==2);
            CheckTitle("消息");
            if(preview) Capture(win,"table-list.png",910);
            if(chat.ResumeTable.Visibility!=Visibility.Visible || chat.WelcomeTitle.Text!="交互设计")
                throw new IOException("No resume action for most recent table");
            Click(chat.ResumeTable);
            await WaitUntil(()=>!round.Busy && round.Title.Text=="交互设计");
            CheckTitle("交互设计 · 议题");
            if(round.Draft.Text!="设计草稿" || round.Active) throw new IOException("Resuming changed draft or called a model");
            Click(round.ShelfContacts);
            await WaitUntil(()=>!chat.Busy && chat.BookPage.Visibility==Visibility.Visible);
            CheckTitle("通讯录");
            Click(chat.Messages);
            Click(chat.ResumeTable);
            await WaitUntil(()=>!round.Busy && round.Title.Text=="交互设计");
            if(round.Draft.Text!="设计草稿" || round.Active) throw new IOException("Directory navigation changed the table draft");
            await WaitUntil(()=>round.DeskList.Items.Count==2);
            round.DeskFilter.Text="程序架构";
            if(round.DeskList.Items.Count!=1) throw new IOException("Desk filter ignored");
            round.DeskList.SelectedIndex=0;
            await WaitUntil(()=>!round.Busy && round.Title.Text=="程序架构");
            if(!round.Draft.Text.StartsWith("讨论消息") || round.StagedMessages.Items.Count!=2 ||
               round.StagedPane.Visibility!=Visibility.Collapsed)
                throw new IOException("Per-table staged chat or topic lost");
            round.DeskFilter.Text="交互设计";
            await WaitUntil(()=>round.DeskList.Items.Count==1);
            round.DeskList.SelectedIndex=0;
            await WaitUntil(()=>!round.Busy && round.Title.Text=="交互设计");
            if(round.Draft.Text!="设计草稿" || round.StagedMessages.Items.Count!=0)
                throw new IOException("Table switch leaked staged chat");
            round.DeskFilter.Clear();
            round.RoundLimit.SelectedIndex=2;
            Click(round.Back);
            await WaitUntil(()=>!chat.Busy && chat.Entries.Items.Count==2);
            chat.Filter.Text="不存在的圆桌";
            if(chat.ResumeTable.Visibility==Visibility.Visible || chat.Entries.Items.Count!=0)
                throw new IOException("No match offered an unrelated table");
            chat.Filter.Text="程序";
            if(chat.Entries.Items.Count!=1 || chat.WelcomeTitle.Text!="程序架构")
                throw new IOException("Table search and resume shortcut disagree");
            chat.Entries.SelectedIndex=0;
            await WaitUntil(()=>!round.Busy && round.Title.Text=="程序架构");
            if(!round.Draft.Text.StartsWith("讨论消息") || !round.Sub.Text.StartsWith("共 4 次　Codex 1"))
                throw new IOException("Failed to restore original table");
            Click(round.Back);
            await WaitUntil(()=>!chat.Busy && chat.Filter.Text=="程序" && chat.Entries.Items.Count==1);
            Click(chat.ClearFilter);
            if(chat.Entries.Items.Count!=2) throw new IOException("Could not clear the table search");
            var transcript=Directory.GetFiles(Path.Combine(dir,"codex","sessions"),"rollout-test-*.jsonl").First();
            File.Move(transcript,transcript+".absent");
            chat.Entries.SelectedIndex=0;
            await WaitUntil(()=>!round.Busy && round.Title.Text=="交互设计" && round.Status.Text.Contains("只读回看"));
            if(round.Order.Items.Count!=3 || round.Preview.IsEnabled || !round.Draft.IsReadOnly || round.Copy.IsEnabled)
                throw new IOException("Missing seat not protected");
            if(preview) Capture(win,"missing-seat.png",910);
            File.Move(transcript+".absent",transcript);
            var missingCli=Path.Combine(dir,"local-access.json");
            File.WriteAllText(missingCli,JsonSerializer.Serialize(new {
                version=1,codex=Path.Combine(dir,"not-installed","codex.exe"),agy=""
            }));
            Click(round.Refresh);
            await WaitUntil(()=>!round.Busy && round.Status.Text.Contains("未找到 Codex 可执行文件"));
            if(!round.Draft.IsReadOnly || round.Preview.IsEnabled ||
                !round.CreateHint.Text.Contains("本机接入") || round.CreateHint.Text.Contains("席位缺失"))
                throw new IOException("Missing executable confused with a missing session");
            File.Delete(missingCli);
            Click(round.Refresh);
            await WaitUntil(()=>!round.Busy && !round.Draft.IsReadOnly && round.Preview.IsEnabled);
            if(round.Draft.Text!="设计草稿") throw new IOException("Draft leaked across tables");
            Click(round.More);
            Click(round.NewTable);
            await WaitUntil(()=>!round.Busy && round.Order.Items.Count==0);
            if(round.DeskName.Text!="" || round.Draft.Text!="" || round.SaveTable.IsEnabled)
                throw new IOException("New table inherited original settings");
            Click(round.Back);
            await WaitUntil(()=>!chat.Busy && chat.Entries.Items.Count==2);
            Click(chat.OpenExamples);
            if(chat.Examples.Visibility!=Visibility.Visible) throw new IOException("Could not open demo hub");
            if(preview) Capture(win,"demo-picker.png",900,620);
            Click(chat.Example);
            await WaitUntil(()=>!chat.Busy && chat.Draft.Text.Contains("@全体"));
            Click(chat.Send);
            await WaitUntil(()=>!chat.Busy && chat.Feed.Items.Count==3 && chat.Status.Text.Contains("2/5"));
            chat.Draft.Text="那新增成员能看到哪些历史？";
            chat.Recipient.SelectedIndex=2;
            if (preview) {
                Capture(win,"chat-preview.png");
                Capture(win,"narrow-preview.png",910);
                Click(chat.Invite);
                Click(Buttons(chat.Choices).First(b=>b.Content?.ToString()?.Contains("Claude Code")==true));
                Capture(win,"guest-preview.png");
                Click(chat.CloseEditor);
            }
            var root=(FrameworkElement)win.Content;
            root.Measure(new Size(1140,770));
            root.Arrange(new Rect(0,0,1140,770));
            root.UpdateLayout();
            Click(Buttons(chat.Feed).Last(b=>b.Content?.ToString()=="引用"));
            if (chat.QuoteBar.Visibility!=Visibility.Visible) throw new IOException("Quote unavailable");
            Click(chat.Contacts);
            CheckTitle("私聊群聊");
            chat.Entries.SelectedIndex=0;
            await WaitUntil(()=>!chat.Busy && chat.Title.Text=="林溪");
            CheckTitle("林溪 · 私聊");
            if (chat.Draft.Text!="" || chat.QuoteBar.Visibility==Visibility.Visible)
                throw new IOException("A group draft leaked into a DM");
            chat.Draft.Text="单独聊交互";
            Click(chat.Send);
            await WaitUntil(()=>chat.Feed.Items.Count==2 && !chat.Busy);
            Click(chat.Messages);
            chat.Entries.SelectedIndex=1;
            await WaitUntil(()=>!chat.Busy && chat.Title.Text=="圆桌设计讨论");
            CheckTitle("圆桌设计讨论 · 群聊");
            if (!chat.Draft.Text.StartsWith("那新增") || chat.Recipient.SelectedIndex!=2 ||
                chat.Feed.Items.Count!=3 || chat.QuoteBar.Visibility!=Visibility.Visible)
                throw new IOException("Group draft, target or messages not restored");
            Click(chat.OpenExamples);
            Click(chat.Workbench);
            CheckTitle("本地模拟");
            var a = win.LeftDesk;
            var b = win.RightDesk;
            a.Scenario.SelectedIndex = 1;
            Click(a.Send);
            await WaitUntil(() => a.State == "waiting_approval" && b.Send.IsEnabled);
            Click(b.Send);
            await WaitUntil(() => b.State == "running" && a.Action.IsEnabled && win.Timeline.Items.Count >= 4);
            if (preview) Capture(win);
            Click(a.Action);
            await WaitUntil(() => a.State == "running" && b.Action.IsEnabled);
            Click(b.Action);
            await WaitUntil(() => b.Badge.Text == "已取消" && a.Badge.Text == "已完成" && win.Demo.IsEnabled);
            win.Filter.SelectedIndex = 2;
            if (win.Timeline.Items.Count < 4) throw new IOException("Missing events for table B");
        }
        finally { await win.StopAsync(); }

        var reopened = new MainWindow();
        try
        {
            await reopened.StartAsync(dir);
            var chat=reopened.Chat;
            if (chat.Entries.Items.Count!=5 || chat.Title.Text!="林溪" || chat.Feed.Items.Count!=2)
                throw new IOException("Chat records not restored");
            chat.Filter.Text="交互设计";
            chat.Entries.SelectedIndex=0;
            await WaitUntil(()=>!reopened.Round.Busy && reopened.Round.Title.Text=="交互设计");
            ArrangeRoom(reopened,1280);
            if(reopened.Round.SettingsDivider.Visibility!=Visibility.Visible) Click(reopened.Round.SettingsToggle);
            ArrangeRoom(reopened,1280);
            if(Math.Abs(reopened.Round.SideColumn.ActualWidth-248)>1 || Math.Abs(reopened.Round.SettingsColumn.ActualWidth-332)>1)
                throw new IOException("Shared column widths lost on restart");
            if(reopened.Round.Draft.Text!="设计草稿" || reopened.Round.Order.Items.Count!=3 || reopened.Round.RoundLimit.SelectedIndex!=2)
                throw new IOException("Draft or desk preferences not restored on restart");
            Click(reopened.Round.Back);
            await WaitUntil(()=>!chat.Busy);
            Click(chat.Contacts);
            Click(chat.New);
            chat.Nickname.Text="另一张桌";
            Click(chat.Save);
            await WaitUntil(()=>!chat.Busy && chat.Title.Text=="另一张桌");
            Click(chat.Invite);
            chat.Guests.SelectedIndex=1;
            Click(chat.Save);
            await WaitUntil(()=>!chat.Busy && chat.SeatList.Children.Count==1);
            if (chat.Feed.Items.Count!=0) throw new IOException("New table contains old posts");
            chat.Draft.Text="这轮请先停一下";
            Click(chat.Send);
            await WaitUntil(()=>!chat.Busy && chat.Stop.Visibility==Visibility.Visible);
            Click(chat.Stop);
            await WaitUntil(()=>!chat.Busy && chat.Status.Text.Contains("用户叫停"));
            if (chat.Feed.Items.Count!=1) throw new IOException("Late post after stopping");
            Click(chat.Contacts);
            Click(chat.AddPerson);
            chat.Nickname.Text="测试成员";
            chat.Persona.Text="言简意赅";
            chat.Tags.Text="测试";
            Click(chat.Save);
            await WaitUntil(()=>!chat.Busy && chat.Title.Text=="测试成员");
            Click(chat.OpenExamples);
            Click(chat.Workbench);
            if (reopened.LeftDesk.Badge.Text!="已完成" || reopened.RightDesk.Badge.Text!="已取消")
                throw new IOException("Restart did not restore both states: " + reopened.Note.Text);
            var a = reopened.LeftDesk;
            var b = reopened.RightDesk;
            a.Scenario.SelectedIndex = 0;
            b.Session.SelectedIndex = a.Session.SelectedIndex;
            Click(a.Send);
            await WaitUntil(() => a.State=="running" && b.Send.IsEnabled);
            Click(b.Send);
            await WaitUntil(() => b.State=="queued" && a.Action.IsEnabled);
            if (!b.Detail.Text.Contains("甲桌")) throw new IOException("Queue owner not shown");
            Click(a.Action);
            await WaitUntil(() => a.State=="cancel_requested" && b.State=="queued");
            await WaitUntil(() => a.Badge.Text=="已取消" && b.State=="running" && b.Action.IsEnabled);
            Click(b.Action);
            await WaitUntil(() => b.Badge.Text=="已取消" && reopened.Demo.IsEnabled);
        }
        finally { await reopened.StopAsync(); }
        await WorkPanelSmoke.RunAsync(dir, Click, WaitUntil, Buttons, preview);
    }
}

public partial class RoundView
{
    internal void CheckWritingArea(Action<int> arrange)
    {
        static void Check(bool ok,string why) { if(!ok) throw new IOException(why); }
        arrange(1280);
        int before=StagedMessages.Items.Count;
        Check(Draft.ActualHeight>=148 && ComposerGrip.Visibility==Visibility.Visible,"Small chat editor");
        var sample=string.Join("\r\n",Enumerable.Repeat("仅本地文字，调整范围不发送。",32));
        Draft.Text=sample;
        arrange(1280);
        Check(Draft.ActualHeight>151 && Draft.ActualHeight<=Body.ActualHeight*.48+1 &&
              Draft.ExtentHeight>Draft.ViewportHeight,"Composer did not grow and scroll at half height: "+Draft.ActualHeight);
        Draft.Select(7,4);
        var selected=Draft.SelectedText;
        SetExpanded(true,false);
        arrange(916);
        Check(writingExpanded && Grid.GetColumnSpan(ComposerFrame)==3 && Draft.SelectionStart==7 &&
              Draft.SelectedText==selected && Draft.Text==sample,"Expanded draft or selection lost");
        SetExpanded(false,false);
        arrange(1280);
        Check(!writingExpanded && Grid.GetColumnSpan(ComposerFrame)==1 && Draft.SelectedText==selected &&
              Draft.Text==sample,"Restoring editor lost text");
        Draft.Clear();
        arrange(1280);
        ComposerGrip.RaiseEvent(new DragDeltaEventArgs(0,-42){RoutedEvent=Thumb.DragDeltaEvent});
        arrange(1280);
        Check(Draft.ActualHeight>=190,"Drag to expand");
        writingHeight=null;
        LayoutWritingArea();
        var names=new MentionSearch();
        Check(names.Matches("云舟",1,"云") && names.Matches("宁静",2,"nj") &&
              names.Matches("宁静",2,"ningjing") && !names.Matches("宁静",2,"yz"),
              "Chinese name filter, pinyin or initials failed; ICU unavailable="+names.Unavailable);
        Check(MentionStart("user@ex",7)<0 && MentionStart("问 @abc",6)==2 && MentionStart("＠宁",2)==0,
              "Mention candidate range");
        var popup=new MentionPopupControl();
        int picked=-1;
        popup.Chosen+=i=>picked=i;
        popup.SetItems(["云舟","宁静"],1);
        popup.Measure(new Size(340,300));
        popup.Arrange(new Rect(0,0,340,300));
        popup.UpdateLayout();
        Check(popup.Options.Items.Count==2 && !popup.Focusable && picked==-1,"Mention list stole focus or self-selected");
        popup.SetItems([],0);
        Check(popup.EmptyState.Visibility==Visibility.Visible && picked==-1,"Empty mention list");
        Check(!Active && Feed.Items.Count==0 && before==StagedMessages.Items.Count,"Editor caused a send");
        Console.WriteLine("Composer resize, selection, staged items, pinyin and mention list OK");
    }
    internal void CheckInputAndSearch(Action<int> arrange)
    {
        static void Require(bool test,string label) { if(!test) throw new IOException(""+label); }
        Require(Keyboard.Modifiers==ModifierKeys.None,"Keyboard modifiers being held");
        var original=Feed.ItemsSource;
        var originalCount=StagedMessages.Items.Count;
        var oldBudget=budget;
        using var hidden=new HwndSource(new HwndSourceParameters("Input fixture") {
            WindowStyle=unchecked((int)0x80000000),Width=1,Height=1 });
        KeyEventArgs KeyRoute(Key key,RoutedEvent route) {
            var e=new KeyEventArgs(Keyboard.PrimaryDevice,hidden,Environment.TickCount,key){RoutedEvent=route};
            Draft.RaiseEvent(e); return e;
        }
        Draft.Text="夜航暂存一条";
        var composition=new TextComposition(InputManager.Current,Draft,"夜");
        Draft.RaiseEvent(new TextCompositionEventArgs(Keyboard.PrimaryDevice,composition){RoutedEvent=TextCompositionManager.PreviewTextInputStartEvent});
        Require(imeActive,"not composing");
        KeyRoute(Key.Enter,Keyboard.PreviewKeyDownEvent);
        Require(!enterDown&&!holdTimer.IsEnabled&&StagedMessages.Items.Count==originalCount && Draft.Text=="夜航暂存一条","IME Enter consumed");
        Draft.RaiseEvent(new TextCompositionEventArgs(Keyboard.PrimaryDevice,composition){RoutedEvent=TextCompositionManager.PreviewTextInputEvent});
        Require(!imeActive,"composition not finished");
        Require(KeyRoute(Key.Enter,Keyboard.PreviewKeyDownEvent).Handled,"normal Enter");
        for(int i=0;i<10;i++) KeyRoute(Key.Enter,Keyboard.PreviewKeyDownEvent);
        Require(enterDown && !holdTimer.IsEnabled && StagedMessages.Items.Count==originalCount+1 && Draft.Text=="","held Enter staged more than once");
        KeyRoute(Key.Enter,Keyboard.PreviewKeyUpEvent);
        Require(!enterDown,"key up");
        BeginHold(false);
        Require(holdTimer.IsEnabled,"hold timer start");
        KeyRoute(Key.Enter,Keyboard.PreviewKeyUpEvent);
        Require(!holdTimer.IsEnabled&&ChatFill.ScaleX==0,"release must cancel hold");
        BeginHold(false);
        Draft.RaiseEvent(new KeyboardFocusChangedEventArgs(Keyboard.PrimaryDevice,Environment.TickCount,Draft,FindText){RoutedEvent=Keyboard.LostKeyboardFocusEvent});
        Require(!holdTimer.IsEnabled&&!imeActive&&!enterDown,"focus loss");
        BeginHold(false);
        Draft.Text="打断长按";
        Require(!holdTimer.IsEnabled,"draft changed while holding");
        Draft.Clear();
        BeginHold(false);
        var old=TotalLimit.Text;
        var oldDefaults=defaultLimits;
        TotalLimit.Text="31";
        Require(!holdTimer.IsEnabled,"Changing the scope must cancel a held batch");
        TotalLimit.Text=old;
        defaultLimits=oldDefaults;
        Draft.Clear();
        RemoveStaged(new Button{Tag=composerDraft.Parts.Last().Id},new RoutedEventArgs());
        Require(!Active && Feed.Items.Count==0 && oldBudget==budget && StagedMessages.Items.Count==originalCount && Review.Visibility!=Visibility.Visible,"staged delivery");
        Console.WriteLine("IME events, repeated Enter, early release, lost focus, changed text, no dispatch OK");
        string KeyText(int i)=>"### 第 "+i+" 条\n\n**"+(i is 19 or 117 or 157 or 158?"月港灯塔":"日常检查")+"**　👩🏽‍💻🌙\n\n"+string.Concat(Enumerable.Repeat("专注计时器 · 夜航 第 "+i+" 条。",4));
        Post Row(int i)=>new Post("user",KeyText(i),1700000000000L+i,"虚构席",null,false,i,null,"question",false,null,null,null);
        var rows=Enumerable.Range(1,150).Select(Row).ToArray();
        void Refresh(Post[] data) {Feed.ItemsSource=data;UpdateTopic(data);arrange(1240);}
        void Next() { FindNext(this,new RoutedEventArgs()); Body.UpdateLayout(); }
        void Hit(string label,int expected,string rank) =>
            Require(Status.Text.StartsWith($"原话 #{expected}　") && FindCount.Text==rank,
                $"{label}: expected #{expected}, {rank}, got {Status.Text}, {FindCount.Text}");
        var originalBar=FindBar.Visibility;
        try {
            FindBar.Visibility=Visibility.Visible;
            Refresh(rows);
            FindText.Text="月港灯塔";
            Next();Hit("first",117,"1 / 2");
            var target=rows[116];
            var line=(FrameworkElement)Feed.ItemContainerGenerator.ContainerFromItem(target);
            Require(line!=null && line.TranslatePoint(new Point(),Scroll).Y<Scroll.ViewportHeight && line.TranslatePoint(new Point(),Scroll).Y+line.ActualHeight>0,"matched post invisible");
            MessageBody? BodyIn(DependencyObject node) {
                if(node is MessageBody m && m.Text==target.Text) return m;
                for(int i=0;i<VisualTreeHelper.GetChildrenCount(node);i++) {
                    var found=BodyIn(VisualTreeHelper.GetChild(node,i));if(found!=null)return found;
                }
                return null;
            }
            var body=BodyIn(line!);
            if(body?.Child is not RichTextBox box) throw new IOException("missing formatted message");
            box.SelectAll();
            var memory=new DataObject(DataFormats.UnicodeText,box.Selection.Text);
            box.RaiseEvent(new DataObjectCopyingEventArgs(memory,false));
            Require(Equals(memory.GetData(DataFormats.UnicodeText),target.Text),"copy changed text");
            var button=new Button{Tag=target.Number};
            QuoteClicked(button,new RoutedEventArgs());
            Require(QuoteLabel.ToolTip?.ToString()==$"#{target.Number} · {target.Speaker}　{target.Text}","quote changed text");
            QuoteClicked(button,new RoutedEventArgs());
            arrange(928);arrange(1520);
            Console.WriteLine("150 posts, find, visible position, quote and in-memory copy match Markdown and emoji OK");
            Refresh([..rows,Row(151)]);Next();Hit("unrelated arrival",19,"2 / 2");
            Refresh([..rows,Row(151),Row(157)]);Next();Hit("new matching arrival and wrap",157,"1 / 3");
            Refresh([..rows,Row(151),Row(157)]);Next();Hit("same feed refresh",117,"2 / 3");
            Refresh([..rows,Row(151),Row(157),Row(158)]);
            Require(FindCount.Text=="3 / 4","matching arrival moved selected post");
            rows[116]=target with {Withdrawn=true};
            Refresh([..rows,Row(151),Row(157),Row(158)]);
            Require(FindCount.Text=="共 3 条","withdrawn match still selected");
            Next();Hit("withdrawn result",19,"3 / 3");
            FindText.Text="没有这个词";Next();
            Require(FindCount.Text=="无匹配","empty search result");

            FindText.Text="第 55 条";Next();Hit("changed query",55,"1 / 1");
            var decision=Row(160) with {Kind="decision",Sources=[19,117,161,162]};
            Refresh([..rows,decision,decision with {Number=161,Private=true},decision with {Number=162,Withdrawn=true},
                decision with {Number=163,Author="member"}]);
            Require(PlanDecisions() is [{Number:160,Sources:[19]}],"only public user decisions and visible sources may be offered");
            Require(!Active && oldBudget==budget && StagedMessages.Items.Count==originalCount,"search changed state");
        }finally {
            FindBar.Visibility=originalBar;FindText.Text="";Feed.ItemsSource=original;UpdateTopic([]);arrange(1240);
        }
    }
}
