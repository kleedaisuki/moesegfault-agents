using System.Text.Json.Nodes;

namespace Magents;

internal sealed class UsageException(string message) : Exception(message);

internal sealed class Args
{
    private readonly Dictionary<string, string?> options;
    public List<string> Positionals { get; }
    public string ApiUrl { get; }
    public bool VersionAtRoot { get; }
    public Args(string[] source)
    {
        options = new(StringComparer.Ordinal);
        Positionals = [];
        bool literal = false;
        for (int i = 0; i < source.Length; i++)
        {
            string token = source[i];
            if (literal) { Positionals.Add(token); continue; }
            if (token == "--") { literal = true; continue; }
            if (!token.StartsWith('-') || token == "-") { Positionals.Add(token); continue; }
            string name = token switch { "-o" => "output", "-h" => "help", "-V" => "version", _ => token.StartsWith("--") ? token[2..] : throw new UsageException($"unexpected argument '{token}'") };
            int equal = name.IndexOf('=');
            string? value = null;
            if (equal >= 0) { value = name[(equal + 1)..]; name = name[..equal]; }
            bool flag = name is "help" or "version" || CliSpec.IsFlag(name);
            if (flag && value is not null) throw new UsageException($"unexpected value for '--{name}'");
            if (!flag && value is null)
            {
                if (i + 1 >= source.Length || (source[i + 1].StartsWith('-') && source[i + 1] != "-")) throw new UsageException($"a value is required for '--{name}'");
                value = source[++i];
            }
            if (name == "version" && Positionals.Count == 0) VersionAtRoot = true;
            if (!options.TryAdd(name, value)) throw new UsageException($"the argument '--{name}' cannot be used multiple times");
        }
        ApiUrl = Option("api-url", Environment.GetEnvironmentVariable("MAGENTS_API_URL") ?? "https://agents.moesegfault.dev")!;
    }
    private Args(Args source, int skip)
    {
        options = source.options;
        Positionals = source.Positionals.Skip(skip).ToList();
        ApiUrl = source.ApiUrl;
    }
    public Args Slice(int skip) => new(this, skip);
    public string Require(int index) => index < Positionals.Count ? Positionals[index] : throw new UsageException("missing required argument");
    public string? Option(string name, string? fallback = null) => options.TryGetValue(name, out string? value) ? value : fallback;
    public bool Flag(string name) => options.ContainsKey(name);
    public void Validate(int count, string allowed = "", string required = "", int? minimum = null)
    {
        if (Positionals.Count < (minimum ?? count) || Positionals.Count > count) throw new UsageException("unexpected or missing command arguments; use --help");
        HashSet<string> names = new((allowed + " api-url help version").Split(' ', StringSplitOptions.RemoveEmptyEntries), StringComparer.Ordinal);
        foreach (string name in options.Keys) if (!names.Contains(name)) throw new UsageException($"unexpected argument '--{name}'");
        foreach (string name in required.Split(' ', StringSplitOptions.RemoveEmptyEntries)) if (!options.ContainsKey(name)) throw new UsageException($"required argument '--{name}' was not provided");
        RequirePair("events", "stream"); RequirePair("starting-after", "stream");
        if (Option("limit") is { } limit && (!ushort.TryParse(limit, System.Globalization.NumberStyles.AllowLeadingSign, System.Globalization.CultureInfo.InvariantCulture, out ushort number) || number is < 1 or > 100)) throw new UsageException("--limit must be in the range 1 to 100");
        if (Option("starting-after") is { } after && (after.StartsWith('-') || !ulong.TryParse(after, System.Globalization.NumberStyles.AllowLeadingSign, System.Globalization.CultureInfo.InvariantCulture, out _))) throw new UsageException("--starting-after must be an unsigned integer");
        if (Option("order") is { } order && order is not ("asc" or "desc")) throw new UsageException("--order must be asc or desc");
        if (Option("format") is { } format && format is not ("json" or "jsonl" or "markdown")) throw new UsageException("--format must be json, jsonl or markdown");
    }
    private void RequirePair(string option, string required)
    {
        if (Flag(option) && !Flag(required)) throw new UsageException($"'--{option}' requires '--{required}'");
    }
}

internal static class Helpers
{
    public static string Segment(string value)
    {
        if (value.Length == 0 || value.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('_' or '-'))) throw new Exception("Identifier must contain only letters, numbers, '_' or '-'");
        return value;
    }
    public static JsonNode? ReadJson(string path) => AgentConfig.ReadJson(path);
}
