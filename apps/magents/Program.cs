using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json.Nodes;

namespace Magents;

internal static class Program
{
    internal const string Version = "0.3.0";
    public static async Task<int> Main(string[] arguments)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        Console.Out.NewLine = Console.Error.NewLine = "\n";
        try
        {
            var args = new Args(arguments);
            if (args.Flag("version")) { if (!args.VersionAtRoot) throw new UsageException("unexpected argument '--version'"); Console.WriteLine($"magents {Version}"); return 0; }
            int helpIndex = CliSpec.HelpIndex(args.Positionals);
            if (helpIndex >= 0) { CliSpec.Help(args.Positionals.Where((_, index) => index != helpIndex).ToList()); return 0; }
            if (args.Flag("help") || args.Positionals.Count == 0) { CliSpec.Help(args.Positionals, args.Flag("help") ? Console.Out : Console.Error); return args.Flag("help") ? 0 : 2; }
            CliSpec.Validate(args);
            using var api = new Api(args.ApiUrl);
            await Execute(api, args);
            return 0;
        }
        catch (UsageException error) { Console.Error.WriteLine($"error: {error.Message}"); return 2; }
        catch (Exception error) { Console.Error.WriteLine($"Error: {error.Message}"); return 1; }
    }

    private static async Task Execute(Api api, Args args)
    {
        switch (args.Require(0))
        {
            case "auth": await Authentication(api, args.Slice(1)); break;
            case "run": await api.Stream(new JsonObject { ["model"] = args.Require(1), ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = args.Require(2) }), ["stream"] = true }, args.Option("session")); break;
            case "agents": await Agents(api, args.Slice(1)); break;
            case "skills": await Resources(api, args.Slice(1), "/v1/skills"); break;
            case "sessions": await Sessions(api, args.Slice(1)); break;
            case "responses": await Responses.Execute(api, args.Slice(1)); break;
            case "conversations": await Conversations.Execute(api, args.Slice(1)); break;
            case "space": await Space.Execute(api, args.Slice(1)); break;
            case "containers": await api.ResponseObject(args.Require(1) == "show" ? "GET" : "DELETE", "/v1/containers/" + Helpers.Segment(args.Require(2))); break;
            case "models": case "usage": case "account": await api.Print("GET", "/v1/" + args.Require(0)); break;
            case "keys": await Keys(api, args.Slice(1)); break;
            case "byok": await Byok(api, args.Slice(1)); break;
            case "diagnostics": await Diagnostics(api, args); break;
        }
    }

    private static async Task Authentication(Api api, Args args)
    {
        switch (args.Require(0))
        {
            case "login": await Auth.Login(api.Base, args.Flag("no-browser")); break;
            case "logout": await Auth.Logout(api.Base); break;
            case "status": await Auth.Status(api.Base); break;
        }
    }

    private static async Task Agents(Api api, Args args)
    {
        string command = args.Require(0);
        if (command == "init") { await Download.WriteBytes(args.Positionals.Count > 1 ? args.Require(1) : "agent.toml", Encoding.UTF8.GetBytes(AgentConfig.Template().Toml())); return; }
        if (command == "validate") { AgentConfig.Read(args.Require(1)); Console.WriteLine("{\"valid\":true,\"schema_version\":1}"); return; }
        if (command == "publish")
        {
            string? id = args.Option("agent");
            await api.Print(id is null ? "POST" : "PUT", id is null ? "/v1/agents" : "/v1/agents/" + Helpers.Segment(id), AgentConfig.Read(args.Require(1)).ApiBody());
            return;
        }
        if (command == "download")
        {
            var config = AgentConfig.FromApi(await api.Call("GET", "/v1/agents/" + Helpers.Segment(args.Require(1))) ?? throw new Exception("API returned an invalid agent configuration"));
            await Download.WriteBytes(args.Option("output", "agent.toml")!, Encoding.UTF8.GetBytes(config.Toml()));
            return;
        }
        await Resources(api, args, "/v1/agents");
    }

    private static async Task Resources(Api api, Args args, string path)
    {
        string command = args.Require(0);
        string method = command switch { "list" or "show" => "GET", "create" => "POST", "update" => path.EndsWith("agents") ? "PATCH" : "PUT", _ => "DELETE" };
        if (command is "show" or "update" or "delete") path += "/" + Helpers.Segment(args.Require(1));
        JsonNode? body = command is "create" or "update" ? Helpers.ReadJson(args.Require(command == "create" ? 1 : 2)) : null;
        await api.Print(method, path, body, jsonBody: command is "create" or "update");
    }

    private static async Task Sessions(Api api, Args args)
    {
        string command = args.Require(0);
        if (command == "list") { await api.Print("GET", "/v1/sessions"); return; }
        if (command == "workspace") { await Workspace(api, args.Slice(1)); return; }
        string id = Helpers.Segment(args.Require(1));
        if (command == "export") { await Download.Transcript(api, id, args.Option("format", "json")!, args.Option("output")!); return; }
        string path = command == "start" ? $"/v1/agents/{id}/sessions" : $"/v1/sessions/{id}";
        string method = command switch { "show" => "GET", "close" => "DELETE", _ => "POST" };
        JsonNode? body = command switch { "start" => new JsonObject(), "steer" => new JsonObject { ["content"] = args.Require(2) }, _ => null };
        if (command is "resume" or "steer") path += "/" + command;
        await api.Print(method, path, body);
    }

    private static async Task Workspace(Api api, Args args)
    {
        string action = args.Require(0), id = Helpers.Segment(args.Require(1));
        if (action == "download") { await Download.Workspace(api, id, args.Option("output")!); return; }
        if (action == "file") { await Download.WorkspaceFile(api, id, args.Require(2), args.Option("output")!); return; }
        string operation = Helpers.Segment(args.Option("operation-id") ?? Guid.NewGuid().ToString());
        if (operation.Length > 128) throw new Exception("Workspace operation ID must contain 1 to 128 letters, numbers, '_' or '-'");
        var body = new JsonObject { ["operation_id"] = operation };
        if (action == "restore") body["version_id"] = Helpers.Segment(args.Require(2));
        if (args.Option("name") is { } name) body["name"] = name;
        Console.Error.WriteLine("Operation: " + operation);
        var result = await api.Call("POST", $"/v1/sessions/{id}/workspace/{action}", body) as JsonObject ?? throw new Exception("Invalid workspace operation result");
        if (result.ContainsKey("operation_id") && result["operation_id"]?.GetValue<string>() != operation) throw new Exception("Workspace operation result has an inconsistent operation ID; inspect the reported operation");
        result["operation_id"] = operation;
        Api.Print(result);
    }

    private static async Task Keys(Api api, Args args)
    {
        string command = args.Require(0), path = "/v1/api-keys";
        if (command == "delete") path += "/" + Helpers.Segment(args.Require(1));
        await api.Print(command == "list" ? "GET" : command == "create" ? "POST" : "DELETE", path, command == "create" ? new JsonObject { ["name"] = args.Require(1) } : null);
    }

    private static string Protocol(string value) => value switch { "openai" or "openai-compatible" => "openai", "anthropic" => "anthropic", _ => throw new UsageException("protocol must be openai or anthropic") };

    private static async Task Byok(Api api, Args args)
    {
        string action = args.Require(0), path = "/v1/provider-keys";
        if (action == "list") { await api.Print("GET", path); return; }
        if (action is "set" or "delete") path += "/" + Helpers.Segment(args.Require(1));
        if (action == "delete") { await api.Print("DELETE", path); return; }
        string? protocol = action == "add" ? Protocol(args.Require(1)) : args.Option("protocol") is { } p ? Protocol(p) : null;
        string key = ReadPassword();
        var body = new JsonObject { ["api_key"] = key };
        if (protocol is not null) body["protocol"] = protocol;
        if (args.Option("base-url") is { } baseUrl) body["base_url"] = baseUrl;
        if (args.Option("name") is { } name) body["name"] = name;
        await api.Print(action == "add" ? "POST" : "PUT", path, body);
    }

    private static string ReadPassword()
    {
        Console.Error.Write("API key: ");
        if (Console.IsInputRedirected) return Console.ReadLine() ?? "";
        var secret = new StringBuilder();
        while (true)
        {
            ConsoleKeyInfo key = Console.ReadKey(true);
            if (key.Key == ConsoleKey.Enter) { Console.Error.WriteLine(); return secret.ToString(); }
            if (key.Key == ConsoleKey.Backspace) { if (secret.Length > 0) secret.Length--; continue; }
            if (!char.IsControl(key.KeyChar)) secret.Append(key.KeyChar);
        }
    }
    private static async Task Diagnostics(Api api, Args args)
    {
        string os = OperatingSystem.IsWindows() ? "windows" : OperatingSystem.IsMacOS() ? "macos" : "linux";
        string arch = RuntimeInformation.ProcessArchitecture switch { Architecture.X64 => "x86_64", Architecture.Arm64 => "aarch64", _ => RuntimeInformation.ProcessArchitecture.ToString().ToLowerInvariant() };
        var report = new JsonObject { ["consent"] = true, ["client"] = "magents", ["version"] = Version, ["platform"] = $"{os}-{arch}" };
        Api.Print(report);
        if (args.Flag("upload")) await api.Print("POST", "/v1/diagnostics", report);
    }

}
