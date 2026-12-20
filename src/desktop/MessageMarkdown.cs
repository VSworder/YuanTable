using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Documents;
using System.Windows.Media;

namespace YuanTable;

// Reading view only. Construct WPF text elements directly. Never parse XAML or
// HTML, resolve a URI, attach a hyperlink handler or fetch an image.
internal sealed partial class MessageMarkdown(double size, Action<InlineCollection,string,double> put)
{
    private static readonly Brush accent = ColorBrush(100,220,207);
    private static readonly Brush rule = ColorBrush(73,93,102);
    private static readonly Brush code = ColorBrush(34,46,54);
    private static readonly Brush header = ColorBrush(41,61,67);
    private static readonly FontFamily mono = new("Cascadia Mono, Consolas, Microsoft YaHei UI");
    private static Brush ColorBrush(byte r, byte g, byte b)
    {
        var brush = new SolidColorBrush(Color.FromRgb(r,g,b));
        brush.Freeze();
        return brush;
    }

    [GeneratedRegex(@"^[ \t]*(?:#{1,6}[ \t]|>[ \t]|(?:[-+]|\d{1,9}[.)])[ \t]|---|~~~)|[*_`]|\]\(|\|[ \t]*:?-", RegexOptions.Multiline)]
    private static partial Regex Candidate();
    [GeneratedRegex(@"^(#{1,6}|[-+*]|[0-9]{1,9}[.)])[ \t]+")]
    private static partial Regex Prefix();

    internal static bool MightMatch(string text) => Candidate().IsMatch(text);
    private bool formatted;
    private int elements;
    private void Count()
    {
        // Malformed or excessively fragmented input still has the plain view.
        if (++elements > 4096) throw new InvalidOperationException("排版片段过多。");
    }

    internal FlowDocument? Read(string text)
    {
        var doc = new FlowDocument();
        var lines = text.ReplaceLineEndings("\n").Split('\n');
        double gap = 0;
        for (int i=0; i<lines.Length; i++) {
            string raw=lines[i], line=raw.TrimStart(' ','\t');
            if (line.Length==0) { gap=8; continue; }
            Count();
            var p = new Paragraph { Margin=new Thickness(0,gap,0,0) };
            gap=0;
            if (line.StartsWith("```", StringComparison.Ordinal) || line.StartsWith("~~~", StringComparison.Ordinal)) {
                int run = Repeat(line,0);
                int start = i, end=i+1;
                for (;end<lines.Length;end++) {
                    string close=lines[end].Trim();
                    if (close.Length>=run && close[0]==line[0] && Repeat(close,0)==close.Length) break;
                }
                // Leave an unclosed fence visible, including the opening line.
                var block = end==lines.Length?string.Join("\n",lines,start,end-start):
                    string.Join("\n",lines,start+1,end-start-1);
                p.FontFamily=mono;
                p.Background=code;
                p.Padding=new Thickness(10,7,10,7);
                put(p.Inlines,block,size);
                i=end;
                gap=5;
                formatted=true;
            } else if (i+1<lines.Length && line.Contains('|') && TableAt(lines, ref i) is { } table) {
                table.Margin=new Thickness(0,p.Margin.Top,0,0);
                doc.Blocks.Add(table);
                gap=5;
                formatted=true;
                continue;
            } else if (line.Length>=3 && line[0] is '-' or '_' or '*' && Repeat(line,0)==line.TrimEnd().Length) {
                p.BorderBrush=rule;
                p.BorderThickness=new Thickness(0,0,0,1);
                p.LineHeight=1;
                p.LineStackingStrategy=LineStackingStrategy.BlockLineHeight;
                p.Margin=new Thickness(0,Math.Max(6,p.Margin.Top),0,5);
                formatted=true;
            } else {
                string body=raw;
                if (line.StartsWith('>') && (line.Length==1 || char.IsWhiteSpace(line[1]))) {
                    p.BorderBrush=accent;
                    p.BorderThickness=new Thickness(2,0,0,0);
                    p.Padding=new Thickness(9,2,0,2);
                    body=line[1..].TrimStart();
                    line=body;
                    formatted=true;
                }
                double font=size;
                var marker=Prefix().Match(line);
                if (marker.Success) {
                    string token=marker.Groups[1].Value;
                    if (token[0]=='#') {
                        font=size+(token.Length switch { 1=>7,2=>5,3=>3,_=>1 });
                        p.FontSize=font;
                        p.LineHeight=font*1.6;
                        p.FontWeight=FontWeights.Bold;
                        p.Margin=new Thickness(0,doc.Blocks.Count==0?0:9,0,3);
                    } else {
                        string label=token.Length==1?"•":token;
                        double hang=size*(label.Length+1)*0.7;
                        p.TextIndent=-hang;
                        p.Margin=new Thickness(hang+Math.Min(8,body.Length-line.Length)*size*.55,p.Margin.Top,0,0);
                        p.Inlines.Add(new Run(label+"  ") { Foreground=accent,FontWeight=FontWeights.SemiBold });
                    }
                    body=line[marker.Length..];
                    formatted=true;
                }
                InlineText(p.Inlines,body,font);
            }
            doc.Blocks.Add(p);
        }
        return formatted ? doc : null;
    }

    private static int Repeat(string line,int begin)
    {
        int end=begin+1;
        while(end<line.Length && line[end]==line[begin]) end++;
        return end-begin;
    }

    private static List<string> Cells(string raw)
    {
        string line=raw.Trim();
        var result=new List<string>();
        int start=line.StartsWith('|')?1:0;
        for(int i=start;i<line.Length;i++) {
            if (line[i]=='\\') { i++; continue; }
            if (line[i]=='`') {
                int end=line.IndexOf('`',i+1);
                if (end>=0) { i=end; continue; }
            }
            if (line[i]!='|') continue;
            result.Add(line[start..i].Trim());
            start=i+1;
        }
        if (start<line.Length) result.Add(line[start..].Trim());
        return result;
    }

    private Table? TableAt(string[] lines,ref int at)
    {
        if (!lines[at+1].Contains('|') || !lines[at+1].Contains('-')) return null;
        var marks=Cells(lines[at+1]);
        if (marks.Count is <1 or >16 || marks.Any(mark=>
            mark.Trim(':') is not { Length: >0 } dash || dash.Any(ch=>ch!='-'))) return null;
        var columns=Cells(lines[at]);
        if (columns.Count!=marks.Count) return null;
        var table=new Table {CellSpacing=1, Background=rule};
        var group=new TableRowGroup();
        table.RowGroups.Add(group);
        for(int i=0;i<marks.Count;i++) table.Columns.Add(new TableColumn { Width=new GridLength(1,GridUnitType.Star) });
        void Row(List<string> cells,bool first)
        {
            var row=new TableRow {Background=first?header:code};
            if (first) row.FontWeight=FontWeights.SemiBold;
            group.Rows.Add(row);
            for (int c=0;c<marks.Count;c++) {
                Count();
                var p=new Paragraph { Margin=new Thickness(0) };
                if (marks[c].EndsWith(':')) p.TextAlignment=marks[c].StartsWith(':')?TextAlignment.Center:TextAlignment.Right;
                InlineText(p.Inlines,cells[c],size);
                row.Cells.Add(new TableCell(p) {Padding=new Thickness(7,4,7,4)});
            }
        }
        Row(columns,true);
        at++;
        while(at+1<lines.Length && lines[at+1].Contains('|')) {
            // Protocol lines after a Markdown table belong to the speaker.
            if (lines[at+1].StartsWith("【议】",StringComparison.Ordinal) ||
                lines[at+1].StartsWith("【留题】",StringComparison.Ordinal)) break;
            var next=Cells(lines[at+1]);
            if (next.Count!=marks.Count) break;
            Row(next,false);
            at++;
        }
        return table;
    }

    private static bool InWord(string s,int i) =>
        i>=0 && i<s.Length && char.IsAsciiLetterOrDigit(s[i]);

    private static int Closing(string text,int begin,int n,int limit)
    {
        char mark=text[begin];
        int nested=0;
        for (int i=begin+n; i<limit; i++) {
            if (mark!='`' && text[i]=='\\') { i++; continue; }
            if (mark!='`' && text[i]=='`') {
                int end=text.IndexOf('`',i+1,limit-i-1);
                if (end>=0) { i=end; continue; }
            }
            if (text[i]!=mark) continue;
            int run=Repeat(text,i);
            if (mark=='`') {
                if (run==n) return i;
            } else if (!char.IsWhiteSpace(text[i-1])) {
                if (run==n && !((n==1 || mark=='_') && InWord(text,i-1) && InWord(text,i+n))) return i;
                if (run==3 && nested+n==3) return i+nested;
            }
            nested=run;
            i+=run-1;
        }
        return -1;
    }

    private void InlineText(InlineCollection target,string text,double font,int depth=0)
    {
        if (depth>=4) { put(target,text,font); return; }
        int start=0;
        for(int i=0;i<text.Length;) {
            char ch=text[i];
            int end;
            string label;
            Span? span=null;
            // Bound lookahead on broken delimiters. URLs can contain nested
            // parentheses, but remain inert even when the label is formatted.
            int limit=i+Math.Min(4096,text.Length-i);
            if (i+2<limit && ((char.IsAsciiLetter(ch) && text[i+1]==':' && text[i+2]=='\\') ||
                (ch=='\\' && text[i+1]=='\\'))) {
                // Preserve local paths including sequences such as \*.js.
                while(i<text.Length && !char.IsWhiteSpace(text[i])) i++;
                continue;
            }
            if (ch=='\\' && i+1<limit && text[i+1] is '*' or '`' or '|' or '[' or '_') {
                label=text.Substring(i+1,1);
                end=i+2;
            } else if (ch=='[' || (ch=='!' && i+1<limit && text[i+1]=='[')) {
                int open=ch=='!'?i+2:i+1;
                int close=text.IndexOf("](",open,limit-open,StringComparison.Ordinal);
                if (close<0 || text.AsSpan(open,close-open).Contains('[')) { i++; continue; }
                int level=1;
                end=close+2;
                while (level>0 && end<limit) {
                    if (text[end]=='(') level++;
                    if (text[end]==')') level--;
                    end++;
                }
                if (level>0) { i++; continue; }
                label=text[open..close];
                if (ch=='!') label=label.Length==0?"〔图片〕":"〔图片 · "+label+"〕";
                else if (label.Length==0) { i++; continue; }
                span=new Span { Foreground=accent, TextDecorations=TextDecorations.Underline };
            } else if (ch is '`' or '*' or '_') {
                int n=Repeat(text,i);
                int open=i+n;
                if (open>=limit || n>3 || (ch!='`' && (char.IsWhiteSpace(text[open]) ||
                    (n==1 || ch=='_') && InWord(text,i-1) && InWord(text,open)))) { i=open; continue; }
                int close=Closing(text,i,n,limit);
                if (close<=open) { i=open; continue; }
                label=text[open..close];
                end=close+n;
                if (ch=='`') span=new Span { FontFamily=mono, Background=code, Foreground=accent };
                else {
                    span=new Span();
                    if (n>=2) span.FontWeight=FontWeights.Bold;
                    if (n!=2) span.FontStyle=FontStyles.Italic;
                }
            } else { i++; continue; }

            Count();
            if (i>start) put(target,text[start..i],font);
            if (span==null) put(target,label,font);
            else {
                if (ch=='`') put(span.Inlines,label,font);
                else InlineText(span.Inlines,label,font,depth+1);
                target.Add(span);
            }
            formatted=true;
            start=i=end;
        }
        if (start<text.Length) put(target,text[start..],font);
    }
}
