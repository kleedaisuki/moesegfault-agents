namespace Magents;

internal sealed record CommandSpec(string Pattern, string Description, string Options = "", string Required = "")
{
    public string[] Tokens { get; } = Pattern.Split(' ');
    public static bool IsArgument(string token) => token.StartsWith('<') || token.StartsWith('[');
    public bool Matches(IReadOnlyList<string> values, bool prefix = false)
    {
        if (values.Count > Tokens.Length) return false;
        if (!prefix && values.Count < Tokens.Count(token => !token.StartsWith('['))) return false;
        return values.Select((value, index) => IsArgument(Tokens[index]) || value == Tokens[index]).All(match => match);
    }
}

internal static class CliSpec
{
    private static readonly CommandSpec[] Commands =
    [
        new("run <AGENT> <PROMPT>", "Send a prompt and stream the agent's response", "session"),
        new("auth login", "", "no-browser"), new("auth logout", ""), new("auth status", ""),
        new("agents list", ""),
        new("agents init [FILE]", "Write a complete versioned TOML template without login or network access"),
        new("agents validate <FILE>", "Validate agent TOML offline. Use '-' to read from stdin"),
        new("agents publish <FILE>", "Upload TOML as a callable agent in your account; existing session pins never change", "agent"),
        new("agents download <ID>", "Download portable editable TOML, without account metadata or API keys", "output"),
        new("agents create <FILE>", "Read the API agent configuration JSON from a file, or '-' for stdin"),
        new("agents show <ID>", ""), new("agents update <ID> <FILE>", ""), new("agents delete <ID>", ""),
        new("skills list", ""), new("skills show <NAME>", ""),
        new("skills create <FILE>", "Read JSON {\"name\":\"...\",\"instructions\":\"...\"} from a file or '-' for stdin"),
        new("skills update <NAME> <FILE>", "Read JSON {\"instructions\":\"...\"} from a file or '-' for stdin"),
        new("skills delete <NAME>", ""),
        new("sessions list", ""), new("sessions resume <ID>", ""), new("sessions start <AGENT>", ""), new("sessions show <ID>", ""),
        new("sessions steer <ID> <CONTENT>", "Append information while an agent is running"), new("sessions close <ID>", ""),
        new("sessions export <ID>", "Export the original conversation journal, including tool results and pending steering", "format output", "output"),
        new("sessions workspace commit <ID>", "Persist an idle workspace as an immutable version in your Space", "name operation-id"),
        new("sessions workspace restore <ID> <VERSION>", "Restore an owned version into an idle workspace, preserving a safety version first", "operation-id"),
        new("sessions workspace download <ID>", "Download a complete integrity-checked tar.zst snapshot, without unpacking it", "output", "output"),
        new("sessions workspace file <ID> <PATH>", "Download one regular file from the snapshot; links and unsafe paths are rejected", "output", "output"),
        new("responses count <FILE>", "Count the server-rendered input from JSON; use '-' for stdin. No local estimates"),
        new("responses compact <FILE>", "Compact from JSON; return the complete reusable window, not a text summary", "idempotency-key"),
        new("responses create <FILE>", "Create from Responses API JSON; use '-' for stdin. Local tools are never auto-executed", "session stream events idempotency-key"),
        new("responses run <AGENT> <PROMPT>", "Start or continue a text response. Use create for files and local function tools", "session previous background stream events idempotency-key"),
        new("responses show <ID>", "Retrieve a saved response without replaying its input", "stream starting-after events"),
        new("responses cancel <ID>", "Request cancellation; inspect the returned response for its durable status"),
        new("responses delete <ID>", "Delete a saved response, not the whole session or Space"),
        new("responses inputs <ID>", "Page through the accepted inputs for a saved response", "limit after"),
        new("conversations create <FILE>", "Read JSON {\"metadata\":{},\"items\":[]} from FILE or '-'; either field may be omitted", "idempotency-key"),
        new("conversations show <ID>", ""),
        new("conversations update <ID> <FILE>", "Replace metadata from JSON {\"metadata\":{...}} in FILE or '-'"),
        new("conversations delete <ID>", "Delete the conversation object; retained items require the separate purge operation"),
        new("conversations purge <ID>", "Permanently purge retained items after delete and completion of active responses"),
        new("conversations items <ID> list", "", "limit after order"),
        new("conversations items <ID> show <ITEM>", ""),
        new("conversations items <ID> create <FILE>", "Append JSON {\"items\":[...]} from FILE or '-'; never automatically retries"),
        new("conversations items <ID> delete <ITEM>", ""),
        new("containers show <ID>", ""),
        new("containers delete <ID>", "Delete the code container, not its creator's session or financial history"),
        new("space show", "Show your Space and its storage usage"),
        new("space rename <NAME>", "Rename your Space without moving or deleting its files"),
        new("space files list", "", "limit after"),
        new("space files upload <FILE>", "Upload one regular file, streamed from disk; never automatically retries", "name content-type"),
        new("space files show <ID>", ""), new("space files rename <ID> <NAME>", ""),
        new("space files download <ID>", "Download a file with length and checksum verification. Never overwrites", "output", "output"),
        new("space files delete <ID>", ""), new("space versions list", "", "limit after"), new("space versions show <ID>", ""),
        new("space versions download <ID>", "Download a complete integrity-checked archive. Never overwrites or extracts", "output", "output"),
        new("models", "List upstream models and their capabilities"), new("usage", "Show metered resource and model usage"),
        new("account", "Show account plan and limits"),
        new("keys list", ""), new("keys create <NAME>", ""), new("keys delete <ID>", ""),
        new("byok list", ""),
        new("byok add <PROTOCOL>", "Add an OpenAI-compatible or Anthropic endpoint. The key is read with a hidden prompt", "base-url name", "base-url"),
        new("byok set <ID>", "Rotate an owned credential key. Legacy openrouter/deepseek aliases remain supported", "protocol base-url name"),
        new("byok delete <ID>", ""),
        new("diagnostics", "Preview or explicitly upload a minimal diagnostics report", "upload consent")
    ];

    private static readonly Dictionary<string, string> Groups = new(StringComparer.Ordinal)
    {
        [""] = "Your agents, from a terminal. Add --help to any command to explore further",
        ["auth"] = "Manage moeSegFault account authentication",
        ["agents"] = "Discover and manage agent configurations",
        ["skills"] = "Manage personalized skills pinned into new sessions",
        ["sessions"] = "Start, inspect, steer, or close conversations",
        ["sessions workspace"] = "Persist, restore, or download a workspace",
        ["responses"] = "Create, inspect, and continue Responses API executions",
        ["conversations"] = "Manage durable Conversations and their original items, independently of sessions",
        ["conversations items"] = "Append, page, inspect, or delete original conversation items",
        ["containers"] = "Inspect or delete an owned code container without starting a model run",
        ["space"] = "Manage uploaded files and immutable workspace versions",
        ["space files"] = "Upload and manage your files",
        ["space versions"] = "Discover and download immutable workspace versions across your Space",
        ["keys"] = "Manage API access keys",
        ["byok"] = "Manage your upstream provider credentials"
    };

    private static readonly Dictionary<string, (string Syntax, string Description)> Options = new(StringComparer.Ordinal)
    {
        ["session"] = ("--session <SESSION>", "Use an existing session, including its immutable model and tool pin"),
        ["no-browser"] = ("--no-browser", "Print the authorization URL instead of opening the system browser"),
        ["agent"] = ("--agent <AGENT>", "Replace this owned agent instead of creating a new one"),
        ["output"] = ("-o, --output <OUTPUT>", "New output file; '-' explicitly writes to stdout. Never overwrites"),
        ["format"] = ("--format <FORMAT>", "[default: json] [possible values: json, jsonl, markdown]"),
        ["name"] = ("--name <NAME>", ""),
        ["operation-id"] = ("--operation-id <OPERATION_ID>", "Reuse the reported operation ID only to recover this exact same operation"),
        ["idempotency-key"] = ("--idempotency-key <IDEMPOTENCY_KEY>", "Reuse only for an explicit retry of the identical operation. Never auto-retries"),
        ["stream"] = ("--stream", "Stream text and report response/session identities on stderr"),
        ["events"] = ("--events", "Print complete typed events as JSONL instead of text deltas; requires --stream"),
        ["previous"] = ("--previous <PREVIOUS>", "Continue or fork a retained response"),
        ["background"] = ("--background", "Return a durable response immediately instead of waiting for its answer"),
        ["starting-after"] = ("--starting-after <STARTING_AFTER>", "Resume after this event sequence number to avoid retransferring earlier events; requires --stream"),
        ["limit"] = ("--limit <LIMIT>", "Maximum results in this page. Follow last_id when has_more is true [default: 20] [range: 1..100]"),
        ["after"] = ("--after <AFTER>", "Continue after the previous page's last_id"),
        ["order"] = ("--order <ORDER>", "[default: desc] [possible values: asc, desc]"),
        ["content-type"] = ("--content-type <CONTENT_TYPE>", "Media type of the uploaded bytes [default: application/octet-stream]"),
        ["base-url"] = ("--base-url <BASE_URL>", ""),
        ["protocol"] = ("--protocol <PROTOCOL>", "Existing credential routes are immutable; use add to select a different endpoint [possible values: openai, anthropic]"),
        ["upload"] = ("--upload", "Upload the displayed report; requires --consent"),
        ["consent"] = ("--consent", "Requires --upload")
    };

    public static bool IsFlag(string name) => Options.TryGetValue(name, out var option) && !option.Syntax.Contains('<');

    public static int HelpIndex(IReadOnlyList<string> path)
    {
        for (int index = 0; index < path.Count; index++)
        {
            if (path[index] != "help") continue;
            if (Commands.Any(spec => index < spec.Tokens.Length && ( !CommandSpec.IsArgument(spec.Tokens[index]) || spec.Tokens.Skip(index + 1).Any(token => !CommandSpec.IsArgument(token))) && spec.Matches(path.Take(index).ToList(), prefix: true))) return index;
        }
        return -1;
    }

    public static void Validate(Args args)
    {
        CommandSpec spec = Commands.FirstOrDefault(spec => spec.Matches(args.Positionals))
            ?? throw new UsageException("unrecognized command or missing arguments; use --help");
        args.Validate(spec.Tokens.Length, spec.Options, spec.Required, spec.Tokens.Count(token => !token.StartsWith('[')));
        if (spec.Pattern == "diagnostics" && args.Flag("upload") != args.Flag("consent")) throw new UsageException("--upload and --consent require each other");
        if (spec.Pattern == "byok set <ID>" && (args.Option("protocol") is null) != (args.Option("base-url") is null)) throw new UsageException("--protocol and --base-url require each other");
        string? protocol = spec.Pattern == "byok add <PROTOCOL>" ? args.Require(2) : args.Option("protocol");
        if (protocol is not null && protocol is not ("openai" or "openai-compatible" or "anthropic")) throw new UsageException("protocol must be openai or anthropic");
    }

    public static void Help(IReadOnlyList<string> path, TextWriter? writer = null)
    {
        writer ??= Console.Out;
        var normalized = path.ToList();
        for (int index = 0; index < normalized.Count; index++)
        {
            CommandSpec? parent = Commands.FirstOrDefault(spec => index + 1 < spec.Tokens.Length
                && CommandSpec.IsArgument(spec.Tokens[index]) && spec.Tokens[index + 1] == normalized[index]
                && spec.Matches(normalized.Take(index).ToList(), prefix: true));
            if (parent is not null) { normalized.Insert(index, parent.Tokens[index]); index++; }
        }
        path = normalized;
        CommandSpec[] matching = Commands.Where(spec => spec.Matches(path, prefix: true)).ToArray();
        if (matching.Length == 0) throw new UsageException("unrecognized help subcommand; use --help");
        bool leaf = matching.Length == 1 && !matching[0].Tokens.Skip(path.Count).Any(token => !CommandSpec.IsArgument(token));
        string group = string.Join(' ', path.Where((token, index) => !CommandSpec.IsArgument(matching[0].Tokens[index])));
        string description = leaf ? matching[0].Description : Groups.GetValueOrDefault(group, "");
        if (description.Length > 0) writer.WriteLine(description + "\n");
        string invocation = Path.GetFileName(Environment.GetCommandLineArgs()[0]);
        string prefix = path.Count == 0 ? invocation : invocation + " " + string.Join(' ', path);
        if (leaf)
        {
            string requiredOptions = string.Join(' ', matching[0].Required.Split(' ', StringSplitOptions.RemoveEmptyEntries).Select(option => Options[option].Syntax.Replace("-o, ", "")));
            writer.WriteLine("Usage: " + invocation + " " + matching[0].Pattern + (requiredOptions.Length > 0 ? " " + requiredOptions : "") + " [OPTIONS]");
            string[] arguments = matching[0].Tokens.Where(CommandSpec.IsArgument).ToArray();
            if (arguments.Length > 0)
            {
                writer.WriteLine("\nArguments:");
                foreach (string argument in arguments)
                {
                    string note = argument == "[FILE]" ? "[default: agent.toml]" : argument == "<PROTOCOL>" ? "[possible values: openai, anthropic]" : "";
                    writer.WriteLine($"  {argument,-14} {note}");
                }
            }
        }
        else writer.WriteLine($"Usage: {prefix} [OPTIONS] <COMMAND>");
        if (!leaf)
        {
            writer.WriteLine("\nCommands:");
            var printed = new HashSet<string>(StringComparer.Ordinal);
            foreach (CommandSpec spec in matching)
            {
                string? command = spec.Tokens.Skip(path.Count).FirstOrDefault(token => !CommandSpec.IsArgument(token));
                if (command is null || !printed.Add(command)) continue;
                string key = string.Join(' ', path.Append(command));
                writer.WriteLine($"  {command,-14} {Groups.GetValueOrDefault(key, spec.Description)}");
            }
            writer.WriteLine("  help           Print this message or the help of the given subcommand(s)");
        }
        writer.WriteLine("\nOptions:\n      --api-url <API_URL>  [env: MAGENTS_API_URL=] [default: https://agents.moesegfault.dev]");
        if (leaf)
        {
            foreach (string name in matching[0].Options.Split(' ', StringSplitOptions.RemoveEmptyEntries))
            {
                var option = Options[name];
                string detail = option.Description;
                if (name == "output" && matching[0].Pattern == "agents download <ID>") detail += " [default: agent.toml]";
                if (name == "name" && matching[0].Pattern == "space files upload <FILE>") detail = "Use this stored filename instead of the local basename";
                writer.WriteLine($"      {option.Syntax,-38} {detail}");
            }
        }
        writer.WriteLine("  -h, --help               Print help");
        if (path.Count == 0) writer.WriteLine("  -V, --version            Print version");
    }
}
