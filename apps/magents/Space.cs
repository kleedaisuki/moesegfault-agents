using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;

namespace Magents;

internal static class Space
{
    internal const long MaxUploadBytes = 64L * 1024 * 1024;
    internal const long MaxArchiveBytes = 256L * 1024 * 1024;

    public static async Task Execute(Api api, Args args)
    {
        string command = args.Require(0);
        switch (command)
        {
            case "show":
                await api.Print("GET", "/v1/space");
                break;
            case "rename":
                await api.Print("PATCH", "/v1/space", new JsonObject { ["name"] = args.Require(1) });
                break;
            case "files":
                await Files(api, args.Slice(1));
                break;
            case "versions":
                await Versions(api, args.Slice(1));
                break;
            default:
                throw new ArgumentException($"Unknown space command '{command}'");
        }
    }

    internal static string PageQuery(Args args)
    {
        string value = args.Option("limit", "20")!;
        if (!ushort.TryParse(value, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out ushort limit) || limit is < 1 or > 100)
            throw new ArgumentException("limit must be between 1 and 100");
        string query = $"limit={limit}";
        if (args.Option("after") is string after) query += "&after=" + Helpers.Segment(after);
        return query;
    }

    private static async Task Files(Api api, Args args)
    {
        string command = args.Require(0);
        switch (command)
        {
            case "list":
                await api.Print("GET", "/v1/files?" + PageQuery(args));
                break;
            case "upload":
            {
                string file = args.Require(1);
                string name = args.Option("name") ?? System.IO.Path.GetFileName(file);
                ValidateFilename(name);
                string path = "/v1/space/files?filename=" + FormEncode(name) + "&purpose=user_data";
                Api.Print(await api.Upload(path, file, args.Option("content-type", "application/octet-stream")!));
                break;
            }
            case "show":
                await api.Print("GET", FilePath(args.Require(1)));
                break;
            case "rename":
            {
                string name = args.Require(2);
                ValidateFilename(name);
                await api.Print("PATCH", FilePath(args.Require(1)), new JsonObject { ["filename"] = name });
                break;
            }
            case "download":
                await api.Download(FilePath(args.Require(1)) + "/content", RequiredOutput(args), MaxUploadBytes, fileReceipt: true);
                break;
            case "delete":
                await api.Print("DELETE", FilePath(args.Require(1)));
                break;
            default:
                throw new ArgumentException($"Unknown space files command '{command}'");
        }
    }

    private static async Task Versions(Api api, Args args)
    {
        const string path = "/v1/space/workspace-versions";
        string command = args.Require(0);
        switch (command)
        {
            case "list":
                await api.Print("GET", path + "?" + PageQuery(args));
                break;
            case "show":
                await api.Print("GET", path + "/" + Helpers.Segment(args.Require(1)));
                break;
            case "download":
                await api.Download(path + "/" + Helpers.Segment(args.Require(1)) + "/content", RequiredOutput(args), MaxArchiveBytes, checkpoint: true);
                break;
            default:
                throw new ArgumentException($"Unknown space versions command '{command}'");
        }
    }

    internal static void ValidateFilename(string name)
    {
        if (string.IsNullOrWhiteSpace(name) || Encoding.UTF8.GetByteCount(name) > 255 || name.IndexOfAny(['/', '\\', '\0', '\r', '\n']) >= 0 || name is "." or "..")
            throw new ArgumentException("Stored filename must contain 1 to 255 UTF-8 bytes without path separators or newlines");
    }

    private static string FilePath(string id) => "/v1/files/" + Helpers.Segment(id);
    private static string RequiredOutput(Args args) => args.Option("output") ?? throw new ArgumentException("--output is required");

    private static string FormEncode(string value)
    {
        StringBuilder encoded = new();
        foreach (byte b in Encoding.UTF8.GetBytes(value))
        {
            if (b is >= (byte)'a' and <= (byte)'z' or >= (byte)'A' and <= (byte)'Z' or >= (byte)'0' and <= (byte)'9' or (byte)'*' or (byte)'-' or (byte)'.' or (byte)'_') encoded.Append((char)b);
            else if (b == ' ') encoded.Append('+');
            else encoded.Append('%').Append(b.ToString("X2", CultureInfo.InvariantCulture));
        }
        return encoded.ToString();
    }
}
