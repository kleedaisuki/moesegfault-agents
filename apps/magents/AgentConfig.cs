using System.Collections;
using System.Text;
using System.Text.Json.Nodes;
using Tomlyn;
using Tomlyn.Model;
using Tomlyn.Serialization;

namespace Magents;

[TomlSerializable(typeof(TomlTable))]
internal partial class AgentTomlContext : TomlSerializerContext { }

internal sealed class AgentConfig
{
    private const string InvalidToml = "Invalid agent TOML; check schema_version, field names and value types";
    private readonly JsonObject body;
    private AgentConfig(JsonObject body) => this.body = body;

    public static string ReadSource(string path)
    {
        using Stream input = path == "-" ? Console.OpenStandardInput() : File.OpenRead(path);
        using var bytes = new MemoryStream();
        var buffer = new byte[8192];
        while (true)
        {
            int count = input.Read(buffer, 0, Math.Min(buffer.Length, 1024 * 1024 + 1 - (int)bytes.Length));
            if (count == 0) break;
            bytes.Write(buffer, 0, count);
            if (bytes.Length > 1024 * 1024) throw new Exception("Configuration exceeds 1 MiB");
        }
        try { return new UTF8Encoding(false, true).GetString(bytes.GetBuffer(), 0, (int)bytes.Length); }
        catch (DecoderFallbackException) { throw new Exception("Configuration must be UTF-8"); }
    }

    public static JsonNode? ReadJson(string path)
    {
        try { return JsonNode.Parse(ReadSource(path)); }
        catch (System.Text.Json.JsonException) { throw new Exception("Configuration must be valid JSON"); }
    }

    public static AgentConfig Read(string path) => Parse(ReadSource(path));

    public static AgentConfig Parse(string source)
    {
        JsonObject input;
        try
        {
            var table = TomlSerializer.Deserialize(source, AgentTomlContext.Default.TomlTable)
                ?? throw new Exception();
            input = (JsonObject)ToJson(table);
            Fields(input, "schema_version", "name", "instructions", "tools", "skills", "compaction_percent", "workspace", "tool_services", "model");
            if (Number(input, "schema_version", null, uint.MaxValue) != 1)
                throw new Exception("Unsupported agent schema_version; this CLI supports version 1");
            var model = Object(input, "model");
            Fields(model, "provider", "model", "context_window", "max_output_tokens", "credential_id", "protocol");
            Text(model, "provider");
            Number(model, "context_window", null, uint.MaxValue);
            Number(model, "max_output_tokens", null, uint.MaxValue);
        }
        catch (Exception error) when (error.Message != "Unsupported agent schema_version; this CLI supports version 1")
        {
            // TOML parser diagnostics can echo pasted credentials, so never propagate source excerpts.
            throw new Exception(InvalidToml);
        }
        input.Remove("schema_version");
        return new AgentConfig(Normalize(input));
    }

    public static AgentConfig Template() => FromApi(new JsonObject { ["name"] = "My agent" });
    public static AgentConfig FromApi(JsonNode input) => new(Normalize(input as JsonObject ?? throw new Exception("API returned an invalid agent configuration")));
    public JsonNode ApiBody() => body.DeepClone();

    public string Toml()
    {
        var root = new JsonObject { ["schema_version"] = 1 };
        foreach (var item in body) root[item.Key] = item.Value?.DeepClone();
        return TomlSerializer.Serialize((TomlTable)ToToml(root), AgentTomlContext.Default.TomlTable);
    }

    private static JsonNode ToJson(object? value) => value switch
    {
        TomlTable table => new JsonObject(table.Select(item => new KeyValuePair<string, JsonNode?>(item.Key, ToJson(item.Value)))),
        string text => JsonValue.Create(text),
        bool flag => JsonValue.Create(flag),
        long number => JsonValue.Create(number),
        double number => JsonValue.Create(number),
        IEnumerable values => new JsonArray(values.Cast<object?>().Select(ToJson).ToArray()),
        _ => throw new Exception(InvalidToml)
    };

    private static object ToToml(JsonNode node)
    {
        if (node is JsonObject obj)
        {
            var table = new TomlTable();
            foreach (var item in obj)
                if (item.Value is not null) table[item.Key] = ToToml(item.Value);
            return table;
        }
        if (node is JsonArray array)
        {
            var values = new TomlArray();
            foreach (var value in array) values.Add(ToToml(value ?? throw new Exception("Cannot serialize agent TOML")));
            return values;
        }
        var scalar = (JsonValue)node;
        if (scalar.TryGetValue<string>(out var text)) return text;
        if (scalar.TryGetValue<bool>(out var flag)) return flag;
        if (scalar.TryGetValue<long>(out var number)) return number;
        if (scalar.TryGetValue<int>(out var integer)) return (long)integer;
        throw new Exception("Cannot serialize agent TOML");
    }

    private static JsonObject Normalize(JsonObject input)
    {
        string name = Text(input, "name");
        string instructions = Text(input, "instructions", "");
        long percent = Number(input, "compaction_percent", 80, 255);
        if (percent is < 1 or > 99) throw new Exception("compaction_percent must be between 1 and 99");
        if (string.IsNullOrWhiteSpace(name) || Bytes(name) > 100) throw new Exception("name must contain 1 to 100 bytes");
        if (Bytes(instructions) > 64 * 1024) throw new Exception("instructions exceed 64 KiB");
        var model = input.ContainsKey("model") ? Object(input, "model") : new JsonObject { ["model"] = "deepseek/deepseek-v4.1-flash-1017" };
        string provider = Text(model, "provider", "openrouter") switch { "open_router" => "openrouter", "deep_seek" => "deepseek", var other => other };
        Choice(provider, "openrouter", "deepseek", "byok");
        string modelName = Text(model, "model");
        long context = Number(model, "context_window", provider == "byok" ? 131072 : 1048576, uint.MaxValue, nullAsDefault: true);
        long output = Number(model, "max_output_tokens", 8192, uint.MaxValue, nullAsDefault: true);
        if (modelName.Length == 0 || context == 0 || output >= context) throw new Exception("invalid model context or output budget");
        var normalizedModel = new JsonObject { ["provider"] = provider, ["model"] = modelName, ["context_window"] = context, ["max_output_tokens"] = output };
        OptionalText(model, normalizedModel, "credential_id");
        OptionalText(model, normalizedModel, "protocol");
        if (normalizedModel["protocol"] is not null) Choice(Text(normalizedModel, "protocol"), "openai", "responses", "anthropic");
        if (provider == "byok" && normalizedModel["credential_id"] is null) throw new Exception("BYOK requires credential_id");
        var result = new JsonObject
        {
            ["name"] = name, ["instructions"] = instructions,
            ["tools"] = Strings(input, "tools", ["time"]), ["skills"] = Strings(input, "skills", []),
            ["compaction_percent"] = percent, ["workspace"] = Flag(input, "workspace"), ["model"] = normalizedModel
        };
        if (input.ContainsKey("tool_services"))
        {
            var services = NormalizeServices(Object(input, "tool_services"));
            if (services.Count > 0) result["tool_services"] = services;
        }
        return result;
    }

    private static JsonObject NormalizeServices(JsonObject services)
    {
        Fields(services, "code_interpreter", "image_generation", "web_search");
        var result = new JsonObject();
        if (services["code_interpreter"] is not null)
        {
            var source = Object(services, "code_interpreter");
            Fields(source, "provider", "credential_id");
            string provider = Text(source, "provider", "platform");
            Choice(provider, "platform", "workspace_daemon");
            var code = new JsonObject { ["provider"] = provider };
            OptionalText(source, code, "credential_id");
            if (provider == "platform" ? code["credential_id"] is not null : !Identifier(Text(code, "credential_id", "")))
                throw new Exception("Code service requires its own compatible executor credential");
            result["code_interpreter"] = code;
        }
        if (services["web_search"] is not null)
        {
            var source = Object(services, "web_search");
            Fields(source, "provider", "credential_id", "model", "max_output_tokens", "max_tool_calls");
            string provider = Text(source, "provider", "openai_responses");
            Choice(provider, "openai_responses", "deepseek_search", "platform_deepseek");
            var search = new JsonObject { ["provider"] = provider, ["max_output_tokens"] = Number(source, "max_output_tokens", 1024, uint.MaxValue), ["max_tool_calls"] = Number(source, "max_tool_calls", 4, 255) };
            OptionalText(source, search, "credential_id"); OptionalText(source, search, "model");
            bool valid = provider switch
            {
                "platform_deepseek" => search["credential_id"] is null && search["model"] is null,
                "deepseek_search" => Identifier(Text(search, "credential_id", "")) && search["model"] is null,
                _ => Identifier(Text(search, "credential_id", "")) && ModelName(Text(search, "model", ""))
            };
            if (!valid || Number(search, "max_output_tokens") is < 64 or > 8192 || Number(search, "max_tool_calls") is < 1 or > 8) throw new Exception("Invalid search service route");
            result["web_search"] = search;
        }
        if (services["image_generation"] is not null) result["image_generation"] = NormalizeImage(Object(services, "image_generation"));
        return result;
    }

    private static JsonObject NormalizeImage(JsonObject source)
    {
        Fields(source, "provider", "credential_id", "model", "asset_hosts", "capabilities");
        string provider = Text(source, "provider", "platform");
        Choice(provider, "platform", "openai_images", "openrouter_images");
        var image = new JsonObject { ["provider"] = provider };
        OptionalText(source, image, "credential_id"); OptionalText(source, image, "model");
        if (provider == "platform" ? image["credential_id"] is not null : !Identifier(Text(image, "credential_id", ""))) throw new Exception(provider == "platform" ? "Platform image service cannot select a user credential" : "BYOK image service requires credential_id");
        var hosts = Set(source, "asset_hosts", []);
        if ((image["model"] is not null && !ModelName(Text(image, "model"))) || hosts.Count > 16 || hosts.Any(host => !HostName(host))) throw new Exception("Invalid image service route");
        if (hosts.Count > 0) image["asset_hosts"] = Array(hosts);
        if (source["capabilities"] is null) return image;
        if (provider == "platform") throw new Exception("Platform image capabilities are operator managed");
        image["capabilities"] = NormalizeCapabilities(Object(source, "capabilities"));
        return image;
    }

    private static JsonObject NormalizeCapabilities(JsonObject source)
    {
        Fields(source, "version", "edit", "max_references", "mask", "partial_images", "output_formats", "transparent", "sizes", "qualities", "input_fidelity", "moderation", "output_compression");
        long version = Number(source, "version", null, 255), references = Number(source, "max_references", 0, 255), partial = Number(source, "partial_images", 0, 255);
        bool edit = Flag(source, "edit"), mask = Flag(source, "mask"), transparent = Flag(source, "transparent");
        var formats = Set(source, "output_formats", ["png"]); var sizes = Set(source, "sizes", []);
        var qualities = Set(source, "qualities", []); var fidelity = Set(source, "input_fidelity", []); var moderation = Set(source, "moderation", []);
        if (version != 1 || references > 16 || partial > 3 || (!edit && (references > 0 || mask)) || (edit && references == 0)
            || formats.Count == 0 || formats.Any(value => value is not ("png" or "jpeg" or "webp"))
            || sizes.Count > 32 || sizes.Any(size => !ImageDimensions(size)) || qualities.Count > 6
            || qualities.Any(value => value is not ("auto" or "low" or "medium" or "high" or "xhigh" or "max"))
            || fidelity.Any(value => value is not ("low" or "high")) || moderation.Any(value => value is not ("auto" or "low"))
            || (transparent && formats.All(value => value == "jpeg"))) throw new Exception("Invalid image capability contract");
        return new JsonObject
        {
            ["version"] = version, ["edit"] = edit, ["max_references"] = references, ["mask"] = mask,
            ["partial_images"] = partial, ["output_formats"] = Array(formats.OrderBy(value => value == "png" ? 0 : value == "jpeg" ? 1 : 2)),
            ["transparent"] = transparent, ["sizes"] = Array(sizes), ["qualities"] = Array(qualities),
            ["input_fidelity"] = Array(fidelity), ["moderation"] = Array(moderation), ["output_compression"] = Flag(source, "output_compression")
        };
    }

    private static bool ImageDimensions(string size)
    {
        var pair = size.Split('x');
        return size.Length <= 16 && pair.Length == 2 && pair.All(part => part.Length > 0 && part.All(char.IsAsciiDigit))
            && uint.TryParse(pair[0], out uint width) && uint.TryParse(pair[1], out uint height)
            && width is > 0 and <= 16384 && height is > 0 and <= 16384 && (ulong)width * height <= 64 * 1024 * 1024;
    }
    private static int Bytes(string value) => Encoding.UTF8.GetByteCount(value);
    private static bool Identifier(string value) => value.Length is > 0 and <= 256 && value.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-');
    private static bool ModelName(string value) => Bytes(value) is > 0 and <= 256 && value.Trim() == value && !value.Any(char.IsControl);
    private static bool HostName(string value) => value.Length is > 0 and <= 253 && value.Contains('.') && value.All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '-');
    private static void Choice(string value, params string[] allowed) { if (!allowed.Contains(value)) throw new Exception("Invalid agent model or service provider"); }
    private static void Fields(JsonObject source, params string[] allowed) { if (source.Any(item => !allowed.Contains(item.Key))) throw new Exception(InvalidToml); }
    private static JsonObject Object(JsonObject source, string key) => source[key] as JsonObject ?? throw new Exception(InvalidToml);
    private static string Text(JsonObject source, string key, string? fallback = null)
    {
        if (!source.TryGetPropertyValue(key, out var node)) return fallback ?? throw new Exception(InvalidToml);
        return node is JsonValue scalar && scalar.TryGetValue<string>(out var text) ? text : throw new Exception(InvalidToml);
    }
    private static long Number(JsonObject source, string key, long? fallback = null, long maximum = long.MaxValue, bool nullAsDefault = false)
    {
        if (!source.TryGetPropertyValue(key, out var node) || (node is null && nullAsDefault)) return fallback ?? throw new Exception(InvalidToml);
        if (node is JsonValue value && value.TryGetValue<long>(out var number) && number >= 0 && number <= maximum) return number;
        if (node is JsonValue integer && integer.TryGetValue<int>(out var small) && small >= 0 && small <= maximum) return small;
        throw new Exception(InvalidToml);
    }
    private static bool Flag(JsonObject source, string key)
    {
        if (!source.TryGetPropertyValue(key, out var node)) return false;
        return node is JsonValue value && value.TryGetValue<bool>(out bool flag) ? flag : throw new Exception(InvalidToml);
    }
    private static void OptionalText(JsonObject source, JsonObject target, string key)
    {
        if (source[key] is not null) target[key] = Text(source, key);
    }
    private static JsonArray Strings(JsonObject source, string key, string[] fallback)
    {
        if (!source.TryGetPropertyValue(key, out var node)) return Array(fallback);
        if (node is not JsonArray values || values.Any(item => item is not JsonValue value || !value.TryGetValue<string>(out _))) throw new Exception(InvalidToml);
        return (JsonArray)values.DeepClone();
    }
    private static SortedSet<string> Set(JsonObject source, string key, string[] fallback) => new(Strings(source, key, fallback).Select(value => value!.GetValue<string>()), StringComparer.Ordinal);
    private static JsonArray Array(IEnumerable<string> values) => new(values.Select(value => (JsonNode?)JsonValue.Create(value)).ToArray());
}
