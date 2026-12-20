using System.Windows.Controls;

namespace YuanTable;

public partial class DiscussionPreview : ScrollViewer
{
    internal record Field(string Caption,string Value,bool Warning=false);
    internal record Material(string Source,string? Body);
    internal record Card(string Heading,string Route,List<Field> Info,string Summary,List<Material> Materials);
    internal record Preview(string Mode,string Order,Field[] Overview,string Caution,List<Card> Cards);

    public DiscussionPreview()=>InitializeComponent();

    internal void Present(Preview preview)
    {
        Sheet.DataContext=preview;
        ScrollToTop();
    }

    internal void Clear()=>Sheet.DataContext=null;
}
