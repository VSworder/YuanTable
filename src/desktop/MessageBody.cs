using System.Globalization;
using System.Text;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Documents;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace YuanTable;

// Only the view uses the color layer. Keep the actual Unicode sequence in
// the selectable text, including selectors, joiners and skin tones.
public sealed class MessageBody : Decorator
{
    public static readonly DependencyProperty TextProperty = DependencyProperty.Register(
        nameof(Text), typeof(string), typeof(MessageBody),
        new PropertyMetadata("", (d, _) => ((MessageBody)d).Refresh()));
    public string Text { get => (string)GetValue(TextProperty); set => SetValue(TextProperty, value); }
    public static readonly DependencyProperty PlainTextProperty = DependencyProperty.Register(
        nameof(PlainText), typeof(bool), typeof(MessageBody),
        new PropertyMetadata(false, (d, _) => ((MessageBody)d).Refresh()));
    public bool PlainText { get => (bool)GetValue(PlainTextProperty); set => SetValue(PlainTextProperty, value); }

    // A single UI thread owns the cache. Bound both supported and unknown
    // clusters so a long conversation cannot grow the cache without limit.
    private static readonly Dictionary<string, BitmapSource?> images = new(StringComparer.Ordinal);
    private static readonly Queue<string> recent = new();
    private static readonly FontFamily emojiFont = new("Segoe UI Emoji");
    private static BitmapSource? Glyph(string cluster)
    {
        if (images.TryGetValue(cluster, out var cached)) return cached;
        var image = EmojiRaster.Render(cluster, 48);
        if (images.Count >= 384) images.Remove(recent.Dequeue());
        images.Add(cluster, image);
        recent.Enqueue(cluster);
        return image;
    }

    private static bool Candidate(ReadOnlySpan<char> element)
    {
        if (element.Length > 48 || element.Contains('\uFE0E') ||
            Rune.DecodeFromUtf16(element, out var first, out _) != System.Buffers.OperationStatus.Done)
            return false;
        return first.Value is >=0x1F000 and <=0x1FAFF or >=0x2300 and <=0x23FF or
            >=0x25A0 and <=0x27BF or >=0x2B00 and <=0x2BFF or 0x3030 or 0x303D or 0x3297 or 0x3299 ||
            element.Contains('\uFE0F') || element.Contains('\u20E3');
    }

    private List<Run>? ColorRuns(string text, double size)
    {
        List<Run>? runs = null;
        int start = 0;
        for (int i = 0; i < text.Length;) {
            int length = StringInfo.GetNextTextElementLength(text.AsSpan(i));
            var element = text.AsSpan(i, length);
            if (Candidate(element)) {
                string cluster = element.ToString();
                BitmapSource? image;
                try { image = Glyph(cluster); }
                catch (Exception ex) when (ex is not OutOfMemoryException) {
                    ToolTip = "彩色表情渲染失败，保留原文。" + ex.Message;
                    System.Diagnostics.Trace.TraceWarning("{0}", ToolTip);
                    break;
                }
                if (image != null) {
                    runs ??= [];
                    if (i > start) runs.Add(new Run(text[start..i]));
                    runs.Add(new Run(cluster) {
                        FontFamily = emojiFont, FontSize = size * 1.1, Foreground = Brushes.Transparent,
                        Background = new ImageBrush(image) { Stretch = Stretch.Uniform }
                    });
                    start = i + length;
                }
            }
            i += length;
        }
        if (runs != null && start < text.Length) runs.Add(new Run(text[start..]));
        return runs;
    }

    private void PutText(InlineCollection into, string text, double size)
    {
        if (ColorRuns(text, size) is { } runs) into.AddRange(runs);
        else if (text.Length > 0) into.Add(new Run(text));
    }

    private void Refresh()
    {
        string text = Text ?? "";
        double size = TextElement.GetFontSize(this);
        ToolTip = null;
        FlowDocument? doc = null;
        if (!PlainText && MessageMarkdown.MightMatch(text)) {
            try { doc = new MessageMarkdown(size, PutText).Read(text); }
            catch (Exception ex) when (ex is not OutOfMemoryException) {
                ToolTip = "格式显示失败，保留原文。" + ex.Message;
                System.Diagnostics.Trace.TraceWarning("{0}", ToolTip);
            }
        }
        bool markdown = doc != null;
        if (doc == null && ColorRuns(text, size) is { } runs) {
            var paragraph = new Paragraph { Margin = new Thickness(0) };
            paragraph.Inlines.AddRange(runs);
            doc = new FlowDocument(paragraph);
        }
        if (doc == null) {
            Child = new TextBox {
                Text = text, IsReadOnly = true, IsReadOnlyCaretVisible = false, IsUndoEnabled = false,
                Background = Brushes.Transparent, BorderThickness = new Thickness(0), MinHeight = 0,
                Padding = new Thickness(0), FontSize = size, TextWrapping = TextWrapping.Wrap,
                VerticalScrollBarVisibility = ScrollBarVisibility.Disabled
            };
            return;
        }
        doc.PagePadding = new Thickness(0);
        doc.FontSize = size;
        doc.FontFamily = TextElement.GetFontFamily(this);
        doc.Foreground = TextElement.GetForeground(this);
        doc.LineHeight = Math.Max(22, size * 1.65);
        var view = new RichTextBox(doc) {
            IsReadOnly = true, IsReadOnlyCaretVisible = false, IsDocumentEnabled = false, IsUndoEnabled = false,
            Background = Brushes.Transparent, BorderThickness = new Thickness(0), Padding = new Thickness(0),
            VerticalScrollBarVisibility = ScrollBarVisibility.Disabled, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled
        };
        // A rich paste would include the transparent text and the local brush.
        // Keep the same plain Unicode copy behavior as the ordinary TextBox.
        DataObject.AddSettingDataHandler(view, (_, e) => {
            if (e.Format != DataFormats.UnicodeText && e.Format != DataFormats.Text) e.CancelCommand();
        });
        DataObject.AddCopyingHandler(view, (_, e) => {
            var selected = view.Selection;
            string value = selected.Text;
            if (selected.End.CompareTo(doc.Blocks.LastBlock!.ContentEnd) > 0 && value.EndsWith("\r\n", StringComparison.Ordinal))
                value = value[..^2]; // FlowDocument adds a final paragraph terminator.
            if (selected.Start.CompareTo(doc.ContentStart.GetInsertionPosition(LogicalDirection.Forward)) <= 0 &&
                selected.End.CompareTo(doc.Blocks.LastBlock.ContentEnd) >= 0) value = text;
            e.DataObject.SetData(DataFormats.UnicodeText, value);
            e.DataObject.SetData(DataFormats.Text, value);
        });
        if (markdown) {
            var menu = new ContextMenu();
            menu.Items.Add(new MenuItem { Header = "复制选中内容", Command = ApplicationCommands.Copy, CommandTarget = view });
            menu.Items.Add(new MenuItem { Header = "全选", Command = ApplicationCommands.SelectAll, CommandTarget = view });
            var original = new MenuItem { Header = "复制原文" };
            original.Click += (_, _) => {
                try { Clipboard.SetText(text); }
                catch (System.Runtime.InteropServices.ExternalException ex) {
                    MessageBox.Show("复制原文失败。" + ex.Message, "圆桌", MessageBoxButton.OK, MessageBoxImage.Warning);
                }
            };
            menu.Items.Add(original);
            view.ContextMenu = menu;
        }
        Child = view;
    }
}
