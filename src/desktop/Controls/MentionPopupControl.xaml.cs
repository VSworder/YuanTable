using System.Globalization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Threading;

namespace YuanTable;

public partial class MentionPopupControl : UserControl
{
    internal sealed record MentionOption(int Index, string Label, string Initial, bool IsSelected);

    private int currentSelection = -1;

    public event Action<int>? Chosen;

    public MentionPopupControl()
    {
        InitializeComponent();
    }

    public void SetItems(string[] labels, int selectedIndex)
    {
        labels ??= [];
        var rows = new MentionOption[labels.Length];
        for (int i = 0; i < labels.Length; i++)
        {
            var text = labels[i] ?? "";
            rows[i] = new MentionOption(i, text, FirstGlyph(text), i == selectedIndex);
        }

        currentSelection = selectedIndex >= 0 && selectedIndex < rows.Length ? selectedIndex : -1;
        Options.ItemsSource = rows;
        EmptyState.Visibility = rows.Length == 0 ? Visibility.Visible : Visibility.Collapsed;

        if (currentSelection >= 0)
            ScrollSelectionIntoView(currentSelection);
        else
            ListScroll.ScrollToTop();
    }

    private static string FirstGlyph(string label)
    {
        var trimmed = label.Trim().TrimStart('@', '＠').TrimStart();
        if (trimmed.Length == 0) return "@";
        return StringInfo.GetNextTextElement(trimmed, 0);
    }

    private void ScrollSelectionIntoView(int index)
    {
        if (Options.ItemContainerGenerator.ContainerFromIndex(index) is FrameworkElement container)
        {
            container.BringIntoView();
            return;
        }

        if (!IsLoaded) return;
        int expected = index;
        _ = Dispatcher.InvokeAsync(() =>
        {
            if (currentSelection == expected &&
                Options.ItemContainerGenerator.ContainerFromIndex(expected) is FrameworkElement later)
                later.BringIntoView();
        }, DispatcherPriority.Loaded);
    }

    private void RowPressed(object sender, MouseButtonEventArgs e)
    {
        e.Handled = true;
        if (sender is FrameworkElement { DataContext: MentionOption option })
            Chosen?.Invoke(option.Index);
    }

    private void ChromePressed(object sender, MouseButtonEventArgs e)
    {
        e.Handled = true;
    }
}
