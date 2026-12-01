using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Magents;

internal sealed class Api : IDisposable
{
    private const int ConfigLimit = 1024 * 1024;
    private const int ResponseLimit = 16 * 1024 * 1024;
    private readonly Uri origin;
    private readonly HttpClient http;
    public string Base => origin.AbsoluteUri;
    public Api(string value)
    {
        if (!Uri.TryCreate(value, UriKind.Absolute, out var parsed)) throw new Exception("Invalid API URL");
        var local = parsed.Host is "127.0.0.1" or "[::1]" or "::1";
        if (parsed.Scheme != "https" && !(parsed.Scheme == "http" && local))
            throw new Exception("API URL requires HTTPS (HTTP is allowed only for loopback development)");
        if (parsed.UserInfo.Length != 0 || parsed.Query.Length != 0 || parsed.Fragment.Length != 0 || parsed.AbsolutePath != "/")
            throw new Exception("API URL must be an origin without credentials, path, query or fragment");
        origin = parsed;
        http = new HttpClient(new SocketsHttpHandler { AllowAutoRedirect = false, ConnectTimeout = TimeSpan.FromSeconds(15) }) { Timeout = Timeout.InfiniteTimeSpan };
        http.DefaultRequestHeaders.UserAgent.ParseAdd($"magents/{Program.Version}");
    }
    public void Dispose() => http.Dispose();
    private async Task<HttpResponseMessage> Request(string method, string path, JsonNode? body = null, string? session = null, string? key = null, CancellationToken token = default, bool jsonBody = false)
    {
        ValidateKey(key);
        var target = new Uri(origin, path);
        if (target.Scheme != origin.Scheme || target.Authority != origin.Authority) throw new Exception("API request path must remain on the configured origin");
        using var request = new HttpRequestMessage(new HttpMethod(method), target);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", await Auth.AccessToken(Base));
        if (body != null || jsonBody) request.Content = new StringContent(body?.ToJsonString() ?? "null", Encoding.UTF8, "application/json");
        if (session != null) request.Headers.Add("x-agents-session", session);
        if (key != null) request.Headers.Add("idempotency-key", key);
        HttpResponseMessage result;
        try { result = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token); }
        catch (Exception e) when (e is HttpRequestException or IOException) { throw new Exception("API connection failed", e); }
        return Check(result);
    }
    private static void ValidateKey(string? key)
    {
        if (key != null && (key.Length is 0 or > 255 || key.Any(c => c < '!' || c > '~')))
            throw new Exception("Idempotency key must contain 1 to 255 printable non-space ASCII bytes");
    }
    internal static HttpResponseMessage Check(HttpResponseMessage response)
    {
        if (response.IsSuccessStatusCode) return response;
        var correlation = Header(response, "x-moesegfault-correlation-id") ?? "unavailable";
        var status = $"{(int)response.StatusCode} {response.ReasonPhrase}";
        response.Dispose();
        throw new Exception($"API returned {status}; correlation ID: {correlation}");
    }
    private static string? Header(HttpResponseMessage response, string key) => response.Headers.TryGetValues(key, out var values) ? values.FirstOrDefault() : null;
    private static async Task<JsonNode?> ReadJson(HttpResponseMessage response, int limit, CancellationToken token = default)
    {
        if (response.Content.Headers.ContentLength > limit) throw new Exception($"API response exceeds {limit / 1048576} MiB");
        using var bytes = new MemoryStream();
        using var input = await response.Content.ReadAsStreamAsync(token);
        var buffer = new byte[65536];
        while (true)
        {
            var count = await input.ReadAsync(buffer, token);
            if (count == 0) break;
            if (bytes.Length + count > limit) throw new Exception($"API response exceeds {limit / 1048576} MiB");
            bytes.Write(buffer, 0, count);
        }
        try { return JsonNode.Parse(bytes.GetBuffer().AsSpan(0, checked((int)bytes.Length))); }
        catch (JsonException e) { throw new Exception("API returned invalid JSON", e); }
    }
    public async Task<JsonNode?> Call(string method, string path, JsonNode? payload = null, bool jsonBody = false)
    { using var response = await Request(method, path, payload, jsonBody: jsonBody); return await ReadJson(response, ConfigLimit); }
    public Task<JsonNode?> Get(string path) => Call("GET", path);
    public Task<JsonNode?> Post(string path, JsonNode? body = null) => Call("POST", path, body);
    public Task<JsonNode?> Put(string path, JsonNode? body = null) => Call("PUT", path, body);
    public Task<JsonNode?> Patch(string path, JsonNode? body = null) => Call("PATCH", path, body);
    public Task<JsonNode?> Delete(string path) => Call("DELETE", path);
    public static void Print(JsonNode? value)
    { Console.WriteLine(value?.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) ?? "null"); }
    public async Task Print(string method, string path, JsonNode? body = null, bool jsonBody = false)
    {
        using var response = await Request(method, path, body, jsonBody: jsonBody);
        if (response.StatusCode == HttpStatusCode.NoContent) return;
        string text = await response.Content.ReadAsStringAsync();
        if (text.Length == 0) return;
        try { Print(JsonNode.Parse(text)); }
        catch (JsonException error) { throw new Exception("API returned invalid JSON", error); }
    }
    public async Task ResponseObject(string method, string path, JsonNode? body = null)
    { using var response = await Request(method, path, body); if (response.StatusCode != HttpStatusCode.NoContent) Console.WriteLine((await ReadJson(response, ResponseLimit))?.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) ?? "null"); }
    public async Task ResponseOperation(string path, JsonNode? body, string? key = null)
    { using var response = await Request("POST", path, body, key: key, jsonBody: true); if (response.StatusCode != HttpStatusCode.NoContent) Console.WriteLine((await ReadJson(response, ResponseLimit))?.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) ?? "null"); }
    public async Task CreateResponse(JsonNode body, bool rawEvents = false, string? key = null, string? session = null)
    {
        using var response = await Request("POST", "/v1/responses", body, session, key);
        if (body["stream"]?.GetValue<bool>() == true) { await ResponseStream(response, rawEvents); return; }
        var value = await ReadJson(response, ResponseLimit); Print(value);
        var status = value?["status"]?.GetValue<string>();
        if (status is "failed" or "incomplete" or "cancelled")
            throw new Exception($"Response execution {status}; inspect the response ID in the JSON result before retrying");
    }
    public Task ResponsesRun(JsonNode body) => CreateResponse(body);
    public async Task RetrieveResponseStream(string path, bool rawEvents = false)
    { using var response = await Request("GET", path); await ResponseStream(response, rawEvents); }
    private static void ReportSession(HttpResponseMessage response)
    { if (Header(response, "x-agents-session") is { } id) Console.Error.WriteLine($"Session: {id}"); }
    private static async IAsyncEnumerable<string> Events(HttpResponseMessage response)
    {
        using var stream = await response.Content.ReadAsStreamAsync();
        using var reader = new StreamReader(stream, new UTF8Encoding(false, true));
        var data = new StringBuilder();
        while (await reader.ReadLineAsync() is { } line)
        {
            if (line.Length == 0)
            {
                if (data.Length != 0) { data.Length--; yield return data.ToString(); data.Clear(); }
                continue;
            }
            if (line.StartsWith(':')) continue;
            var split = line.IndexOf(':');
            var field = split < 0 ? line : line[..split];
            var value = split < 0 ? "" : line[(split + 1)..];
            if (value.StartsWith(' ')) value = value[1..];
            if (field == "data") data.Append(value).Append('\n');
        }
    }
    public async Task Stream(JsonNode body, string? session = null)
    {
        using var response = await Request("POST", "/v1/chat/completions", body, session);
        ReportSession(response);
        await foreach (var data in Events(response))
        {
            if (data == "[DONE]") { Console.WriteLine(); return; }
            JsonNode? chunk;
            try { chunk = JsonNode.Parse(data); } catch (JsonException e) { throw new Exception("Invalid stream event", e); }
            if (chunk is JsonObject obj && obj.ContainsKey("error")) throw new Exception("Agent execution failed; inspect the session for diagnostics");
            if (chunk?["choices"] is JsonArray choices && choices.Count > 0 && choices[0]?["delta"]?["content"] is JsonValue text)
            { Console.Write(text.GetValue<string>()); Console.Out.Flush(); }
        }
        throw new Exception("Agent stream ended without a completion marker; inspect the session before retrying");
    }
    private static async Task ResponseStream(HttpResponseMessage response, bool rawEvents)
    {
        ReportSession(response); string? reported = null;
        await foreach (var data in Events(response))
        {
            if (data == "[DONE]") break;
            JsonNode? item;
            try { item = JsonNode.Parse(data); } catch (JsonException e) { throw new Exception("Invalid response stream event", e); }
            var id = item?["response"]?["id"]?.GetValue<string>();
            if (id != null && id != reported) { Console.Error.WriteLine($"Response: {id}"); reported = id; }
            if (rawEvents) Console.WriteLine(item?.ToJsonString());
            var type = item?["type"]?.GetValue<string>();
            if (type == "response.output_text.delta" && !rawEvents)
            { Console.Write(item?["delta"]?.GetValue<string>()); Console.Out.Flush(); }
            if (type == "response.completed")
            {
                if (item?["response"]?["status"]?.GetValue<string>() != "completed") throw new Exception("Response completion event has an inconsistent status; inspect the response");
                if (!rawEvents) Console.WriteLine();
                if (item?["response"]?["output"] is JsonArray output && output.Any(x => x?["type"]?.GetValue<string>() == "function_call"))
                    Console.Error.WriteLine("Local function calls returned; inspect the response and submit only authorized results using responses create");
                return;
            }
            if (type is "response.failed" or "response.incomplete" or "response.cancelled" or "error")
                throw new Exception("Response did not complete successfully; inspect the reported response for diagnostics");
        }
        throw new Exception("Response stream ended without a terminal response; inspect the response before retrying");
    }
    public Task<JsonNode?> Upload(string path, string file, string contentType) => UploadFile(path, file, contentType);
    public async Task<JsonNode?> UploadFile(string path, string file, string contentType)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(300));
        await using var source = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read, 65536, FileOptions.Asynchronous | FileOptions.SequentialScan);
        var length = source.Length;
        if ((File.GetAttributes(file) & FileAttributes.Directory) != 0 || length > 64 * 1024 * 1024)
            throw new Exception("Upload must be a regular file no larger than 64 MiB");
        var digest = Convert.ToHexStringLower(await SHA256.HashDataAsync(source, timeout.Token));
        if (source.Position != length || source.Length != length) throw new Exception("Upload file changed while its checksum was being prepared");
        source.Position = 0;
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(origin, path));
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", await Auth.AccessToken(Base));
        request.Headers.Add("x-content-sha256", digest);
        request.Content = new StreamContent(source, 65536);
        request.Content.Headers.ContentType = MediaTypeHeaderValue.Parse(contentType);
        request.Content.Headers.ContentLength = length;
        using var response = Check(await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token));
        var record = await ReadJson(response, ConfigLimit, timeout.Token);
        if (record?["sha256"]?.GetValue<string>() != digest || record?["bytes"]?.GetValue<long>() != length)
            throw new Exception("Upload receipt does not match the local file; inspect Space files before retrying");
        return record;
    }
    public Task DownloadFile(string path, string output, long limit = 64 * 1024 * 1024) => Download(path, output, limit, fileReceipt: true);
    public async Task Download(string path, string output, long limit = 256 * 1024 * 1024, bool checkpoint = false, bool fileReceipt = false)
    {
        using var destination = new PrivateOutput(output, checkpoint || fileReceipt);
        await DownloadTo(path, destination.Stream, limit, checkpoint, fileReceipt);
        await destination.Finish();
    }
    internal async Task DownloadTo(string path, System.IO.Stream output, long limit, bool checkpoint = false, bool fileReceipt = false)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(300));
        using var response = await Request("GET", path, token: timeout.Token);
        var expectedLength = response.Content.Headers.ContentLength;
        if (expectedLength > limit) throw new Exception("Download exceeds the supported size limit");
        string? expectedHash = null;
        if (checkpoint || fileReceipt)
        {
            if (checkpoint && response.Content.Headers.ContentType?.ToString() != "application/zstd") throw new Exception("API returned an unexpected workspace archive format");
            expectedHash = Header(response, checkpoint ? "x-snapshot-sha256" : "x-content-sha256");
            if (expectedHash?.Length != 64 || !expectedHash.All(Uri.IsHexDigit)) throw new Exception("Download is missing its integrity receipt");
            if (expectedLength == null) throw new Exception("Download is missing its length receipt");
        }
        using var hasher = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        using var source = await response.Content.ReadAsStreamAsync(timeout.Token);
        var buffer = new byte[65536]; long length = 0;
        while (true)
        {
            var count = await source.ReadAsync(buffer, timeout.Token); if (count == 0) break;
            length = checked(length + count); if (length > limit) throw new Exception("Download exceeds the supported size limit");
            hasher.AppendData(buffer, 0, count); await output.WriteAsync(buffer.AsMemory(0, count), timeout.Token);
        }
        if (expectedLength != null && expectedLength != length) throw new Exception("Download length does not match its receipt");
        if (expectedHash != null && !Convert.ToHexStringLower(hasher.GetHashAndReset()).Equals(expectedHash, StringComparison.OrdinalIgnoreCase))
            throw new Exception("Download checksum mismatch; no output file was published");
    }
}
