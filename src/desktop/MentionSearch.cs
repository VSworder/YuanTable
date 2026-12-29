using System.Runtime.InteropServices;
using System.Text;

namespace YuanTable;

// Use the Windows copy of ICU, with no dictionary downloads or transliteration
// service. Romanization is a filter only. A match never establishes identity.
internal sealed class MentionSearch
{
    private readonly Dictionary<string,string> spellings=new();
    internal bool Unavailable {get;private set;}

    internal bool Matches(string label,int seat,string query)
    {
        if(query.Length==0 || seat.ToString()==query || seat.ToString("00")==query ||
           label.Contains(query,StringComparison.OrdinalIgnoreCase)) return true;
        if(Unavailable || !query.All(char.IsAsciiLetter) || label.All(char.IsAscii)) return false;
        if(!spellings.TryGetValue(label,out var spelling)) {
            if(!TryRomanize(label,out spelling)) {Unavailable=true;return false;}
            if(spellings.Count>=256) spellings.Clear();
            spellings.Add(label,spelling);
        }
        return spelling.Contains(query,StringComparison.OrdinalIgnoreCase);
    }

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("icu.dll",ExactSpelling=true,CharSet=CharSet.Unicode,CallingConvention=CallingConvention.Cdecl)]
    private static extern IntPtr utrans_openU(string id,int length,int direction,IntPtr rules,int size,IntPtr error,ref int status);
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("icu.dll",ExactSpelling=true,CharSet=CharSet.Unicode,CallingConvention=CallingConvention.Cdecl)]
    private static extern void utrans_transUChars(IntPtr handle,[In,Out] char[] buffer,ref int length,int capacity,int start,ref int limit,ref int status);
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("icu.dll",ExactSpelling=true,CallingConvention=CallingConvention.Cdecl)]
    private static extern void utrans_close(IntPtr handle);

    private static bool TryRomanize(string label,out string keys)
    {
        keys="";
        const string id="Han-Latin; Latin-ASCII";
        try {
            int status=0,length=label.Length,limit=length;
            var handle=utrans_openU(id,id.Length,0,IntPtr.Zero,0,IntPtr.Zero,ref status);
            if(handle==IntPtr.Zero) return false;
            try {
                if(status>0) return false;
                var buffer=new char[length*16+32];
                label.CopyTo(0,buffer,0,length);
                utrans_transUChars(handle,buffer,ref length,buffer.Length,0,ref limit,ref status);
                if(status>0 || length<0 || length>buffer.Length) return false;
                var words=new StringBuilder();
                var initials=new StringBuilder();
                bool start=true;
                foreach(var ch in buffer.AsSpan(0,length)) {
                    if(!char.IsAsciiLetter(ch)) {start=true;continue;}
                    if(start) initials.Append(ch);
                    words.Append(ch);
                    start=false;
                }
                keys=words.ToString()+" "+initials;
                return true;
            } finally { utrans_close(handle); }
        } catch(Exception e) when(e is DllNotFoundException or EntryPointNotFoundException or BadImageFormatException) {
            return false;
        }
    }
}
