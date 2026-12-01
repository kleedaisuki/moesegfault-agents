using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

namespace Magents;

internal static class Auth
{
    const string Service = "dev.moesegfault.agents";
    const uint CredentialPersistEnterprise = 3;
    static long Now => DateTimeOffset.UtcNow.ToUnixTimeSeconds();
    static HttpClient Http() => new(new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(30) };
    static string Required(JsonNode value, string name) => value[name]?.GetValue<string>() ?? throw new Exception($"Missing {name}");
    static string Setting(string name) => Environment.GetEnvironmentVariable(name) ?? throw new Exception($"{name} must identify your deployment's reviewed native OIDC registration");
    static string Base64Url(byte[] value) => Convert.ToBase64String(value).TrimEnd('=').Replace('+', '-').Replace('/', '_');
    static byte[] Decode(string value) => Convert.FromBase64String(value.Replace('-', '+').Replace('_', '/') + new string('=', (4 - value.Length % 4) % 4));
    static bool Equal(string left, string right) => CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(left), Encoding.UTF8.GetBytes(right));

    static FileStream CredentialLock()
    {
        string directory;
        if (OperatingSystem.IsWindows()) directory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "moeSegFault", "magents", "data");
        else if (OperatingSystem.IsMacOS()) directory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Library", "Application Support", "dev.moeSegFault.magents");
        else directory = Path.Combine(Environment.GetEnvironmentVariable("XDG_DATA_HOME") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".local", "share"), "magents");
        Directory.CreateDirectory(directory);
        var file = new FileStream(Path.Combine(directory, "credential.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.ReadWrite);
        try
        {
            if (OperatingSystem.IsLinux() || OperatingSystem.IsMacOS())
            {
                if (flock(file.SafeFileHandle.DangerousGetHandle().ToInt32(), 2) != 0) throw new IOException("Cannot lock credential rotation");
            }
            else
            {
                while (true)
                {
                    try { file.Lock(0, 1); break; }
                    catch (IOException) { Thread.Sleep(50); }
                }
            }
            return file;
        }
        catch { file.Dispose(); throw; }
    }

    static async Task<JsonNode> JsonResponse(HttpResponseMessage response)
    {
        using (response)
        {
            response.EnsureSuccessStatusCode();
            return JsonNode.Parse(await response.Content.ReadAsStringAsync()) ?? throw new Exception("Invalid JSON response");
        }
    }

    sealed record Issuer(JsonNode Configuration, JsonArray Keys, bool AllowsRs256);

    static async Task<Issuer> Discovery(HttpClient http, string issuer)
    {
        var metadata = await JsonResponse(await http.GetAsync(issuer.TrimEnd('/') + "/.well-known/openid-configuration"));
        if (Required(metadata, "issuer") != issuer) throw new Exception("Discovery issuer mismatch");
        var algorithms = metadata["id_token_signing_alg_values_supported"] as JsonArray
            ?? throw new Exception("Discovery omitted its ID token signing algorithms");
        var jwks = await JsonResponse(await http.GetAsync(Required(metadata, "jwks_uri")));
        var keys = jwks["keys"] as JsonArray ?? throw new Exception("Invalid issuer signing keys");
        bool allowsRs256 = algorithms.Any(item => item is JsonValue value && value.TryGetValue<string>(out var name) && name == "RS256");
        return new Issuer(metadata, keys, allowsRs256);
    }

    public static async Task<string> AccessToken(string origin)
    {
        var supplied = Environment.GetEnvironmentVariable("MAGENTS_API_KEY");
        if (supplied is not null) return supplied.Length > 0 ? supplied : throw new Exception("MAGENTS_API_KEY is empty");
        using var rotation = CredentialLock();
        var credential = JsonNode.Parse(Read(origin) ?? throw new Exception("Not logged in; run magents auth login")) ?? throw new Exception("Stored login is invalid; log in again");
        var issuer = Required(credential, "issuer");
        var clientId = Required(credential, "client_id");
        if ((Environment.GetEnvironmentVariable("MAGENTS_OIDC_ISSUER") is string expectedIssuer && expectedIssuer != issuer) || (Environment.GetEnvironmentVariable("MAGENTS_OIDC_CLIENT_ID") is string expectedClient && expectedClient != clientId))
            throw new Exception("Stored login belongs to a different OIDC registration; log in again");
        if (credential["expires_at"]!.GetValue<long>() > Now + 30) return Required(credential, "access_token");
        var refresh = credential["refresh_token"]?.GetValue<string>() ?? throw new Exception("Login expired; run magents auth login");
        using var http = Http();
        var metadata = await Discovery(http, issuer);
        // Retire before dispatch: an ambiguous refresh result must never reuse its predecessor.
        Delete(origin);
        JsonNode token;
        try { token = await JsonResponse(await http.PostAsync(Required(metadata.Configuration, "token_endpoint"), new FormUrlEncodedContent(new Dictionary<string, string> { ["grant_type"] = "refresh_token", ["client_id"] = clientId, ["refresh_token"] = refresh }))); }
        catch { throw new Exception("Refresh failed or had an unknown outcome; run magents auth login"); }
        var successor = token["refresh_token"]?.GetValue<string>() ?? throw new Exception("Issuer did not rotate refresh token; log in again");
        if (Equal(successor, refresh)) throw new Exception("Issuer reused the predecessor refresh token; log in again");
        var next = Credential(token, issuer, clientId);
        Write(origin, next.ToJsonString());
        return Required(next, "access_token");
    }

    public static Task Status(string origin)
    {
        if (Environment.GetEnvironmentVariable("MAGENTS_API_KEY") is not null) { Console.WriteLine("API key supplied by environment"); return Task.CompletedTask; }
        using var rotation = CredentialLock();
        var credential = JsonNode.Parse(Read(origin) ?? throw new Exception("Not logged in"))!;
        Console.WriteLine(credential["expires_at"]!.GetValue<long>() > Now + 30 ? "Logged in" : "Login expired");
        return Task.CompletedTask;
    }

    public static Task Logout(string origin)
    {
        using var rotation = CredentialLock();
        Delete(origin);
        Console.WriteLine("Local login removed. Identity SSO and environment API keys are unchanged.");
        return Task.CompletedTask;
    }

    static JsonObject Credential(JsonNode token, string issuer, string clientId)
    {
        var lifetime = token["expires_in"]?.GetValue<long>() ?? throw new Exception("Issuer did not specify access token lifetime");
        return new JsonObject { ["access_token"] = Required(token, "access_token"), ["refresh_token"] = token["refresh_token"]?.DeepClone(), ["expires_at"] = checked(Now + lifetime), ["issuer"] = issuer, ["client_id"] = clientId };
    }

    public static async Task Login(string origin, bool noBrowser)
    {
        using var http = Http();
        JsonNode config;
        var names = new[] { "MAGENTS_OIDC_ISSUER", "MAGENTS_OIDC_CLIENT_ID", "MAGENTS_OIDC_REDIRECT_URI" };
        if (names.Any(name => Environment.GetEnvironmentVariable(name) is not null)) config = new JsonObject { ["issuer"] = Setting(names[0]), ["native_client_id"] = Setting(names[1]), ["native_redirect_uri"] = Setting(names[2]) };
        else config = await JsonResponse(await http.GetAsync(new Uri(new Uri(origin), "/auth/config")));
        var issuer = Required(config, "issuer");
        if (new Uri(issuer).Scheme != "https") throw new Exception("OIDC issuer must use HTTPS");
        var clientId = Required(config, "native_client_id");
        if (clientId.Length == 0) throw new Exception("Native client registration has not been provisioned");
        var registration = Redirect(Required(config, "native_redirect_uri"));
        using var listener = new TcpListener(IPAddress.Parse(registration.Host.Trim('[', ']')), RegisteredPort(registration));
        listener.Start();
        var redirect = new UriBuilder(registration) { Port = ((IPEndPoint)listener.LocalEndpoint).Port }.Uri;
        var metadata = await Discovery(http, issuer);
        var verifier = Base64Url(RandomNumberGenerator.GetBytes(32));
        var state = Base64Url(RandomNumberGenerator.GetBytes(32));
        var nonce = Base64Url(RandomNumberGenerator.GetBytes(32));
        var fields = new Dictionary<string, string> { ["response_type"] = "code", ["client_id"] = clientId, ["redirect_uri"] = redirect.AbsoluteUri, ["scope"] = "openid profile offline_access", ["state"] = state, ["nonce"] = nonce, ["code_challenge"] = Base64Url(SHA256.HashData(Encoding.ASCII.GetBytes(verifier))), ["code_challenge_method"] = "S256" };
        var authorization = Required(metadata.Configuration, "authorization_endpoint");
        authorization += (authorization.Contains('?') ? "&" : "?") + string.Join("&", fields.Select(pair => Uri.EscapeDataString(pair.Key) + "=" + Uri.EscapeDataString(pair.Value)));
        Console.Error.WriteLine(noBrowser ? "Open the authorization URL in your browser. Login expires in 3 minutes." : "Opening your system browser. Login expires in 3 minutes.");
        if (noBrowser) { Console.WriteLine(authorization); Console.Out.Flush(); }
        else OpenBrowser(authorization);
        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(3));
        try { await ReceiveLogin(listener, redirect, state, nonce, issuer, clientId, verifier, metadata, origin, http, timeout.Token); }
        catch (OperationCanceledException) { throw new Exception("Login timed out"); }
        Console.WriteLine("Logged in. Explore with magents agents --help.");
    }

    static int RegisteredPort(Uri uri)
    {
        var authority = uri.OriginalString.Split('/')[2];
        var suffix = authority.StartsWith('[') ? authority[(authority.LastIndexOf(']') + 1)..] : (authority.Contains(':') ? authority[authority.LastIndexOf(':')..] : string.Empty);
        return suffix.StartsWith(':') ? int.Parse(suffix[1..], System.Globalization.CultureInfo.InvariantCulture) : 0;
    }

    static Uri Redirect(string value)
    {
        var uri = new Uri(value);
        if (uri.Scheme != "http" || uri.Host is not ("127.0.0.1" or "[::1]" or "::1") || uri.UserInfo.Length > 0 || uri.Query.Length > 0 || uri.Fragment.Length > 0)
            throw new Exception("Native redirect must be a registered HTTP loopback URL without credentials, query or fragment");
        return uri;
    }

    static async Task ReceiveLogin(TcpListener listener, Uri redirect, string state, string nonce, string issuer, string clientId, string verifier, Issuer metadata, string origin, HttpClient http, CancellationToken cancellation)
    {
        using var client = await listener.AcceptTcpClientAsync(cancellation);
        if (client.Client.RemoteEndPoint is not IPEndPoint peer || !IPAddress.IsLoopback(peer.Address)) throw new Exception("Non-loopback callback rejected");
        await using var stream = client.GetStream();
        using var bytes = new MemoryStream();
        var buffer = new byte[1024];
        while (!Encoding.UTF8.GetString(bytes.GetBuffer(), 0, (int)bytes.Length).Contains("\r\n\r\n"))
        {
            var size = await stream.ReadAsync(buffer, cancellation);
            if (size == 0 || bytes.Length + size > 8192) throw new Exception("Invalid callback request");
            bytes.Write(buffer, 0, size);
        }
        var line = Encoding.UTF8.GetString(bytes.ToArray()).Split("\r\n")[0].Split(' ');
        if (line.Length < 2 || line[0] != "GET") throw new Exception("Callback must use GET");
        Exception? failure = null;
        try
        {
            var code = Callback(line[1], redirect, state, issuer);
            var token = await JsonResponse(await http.PostAsync(Required(metadata.Configuration, "token_endpoint"), new FormUrlEncodedContent(new Dictionary<string, string> { ["grant_type"] = "authorization_code", ["code"] = code, ["client_id"] = clientId, ["redirect_uri"] = redirect.AbsoluteUri, ["code_verifier"] = verifier }), cancellation));
            ValidateIdToken(token, metadata, issuer, clientId, nonce);
            using var rotation = CredentialLock();
            Write(origin, Credential(token, issuer, clientId).ToJsonString());
        }
        catch (Exception error) { failure = error; }
        var body = failure is null ? "<!doctype html><title>magents</title><h1>Signed in</h1><p>You can return to your terminal.</p>" : "<!doctype html><title>magents</title><h1>Login not completed</h1><p>Return to your terminal for details.</p>";
        var status = failure is null ? "200 OK" : "400 Bad Request";
        await stream.WriteAsync(Encoding.UTF8.GetBytes($"HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Security-Policy: default-src 'none'\r\nConnection: close\r\nContent-Length: {Encoding.UTF8.GetByteCount(body)}\r\n\r\n{body}"), cancellation);
        if (failure is not null) throw failure;
    }

    static string Callback(string target, Uri redirect, string state, string issuer)
    {
        var uri = new Uri(redirect, target);
        if (uri.GetLeftPart(UriPartial.Authority) != redirect.GetLeftPart(UriPartial.Authority) || uri.AbsolutePath != redirect.AbsolutePath) throw new Exception("Unexpected callback path");
        var fields = uri.Query.TrimStart('?').Split('&').Select(pair => pair.Split('=', 2)).Select(pair => (Key: Uri.UnescapeDataString(pair[0].Replace('+', ' ')), Value: pair.Length == 2 ? Uri.UnescapeDataString(pair[1].Replace('+', ' ')) : "")).ToArray();
        string Field(string name) { var values = fields.Where(pair => pair.Key == name).ToArray(); return values.Length == 1 ? values[0].Value : throw new Exception("Missing or duplicate callback field"); }
        if (!Equal(Field("state"), state)) throw new Exception("Login state mismatch");
        if (Field("iss") != issuer) throw new Exception("Authorization response issuer mismatch");
        if (fields.Any(pair => pair.Key == "error")) throw new Exception("Authorization was denied");
        var code = Field("code");
        return code.Length > 0 ? code : throw new Exception("Authorization code is empty");
    }

    static void ValidateIdToken(JsonNode token, Issuer metadata, string issuer, string audience, string nonce)
    {
        var jwt = Required(token, "id_token").Split('.');
        if (jwt.Length != 3) throw new Exception("ID token validation failed");
        var header = JsonNode.Parse(Decode(jwt[0]))!;
        if (Required(header, "alg") != "RS256") throw new Exception("Only RS256 ID tokens are accepted");
        if (!metadata.AllowsRs256) throw new Exception("ID token signing algorithm is not allowed by the issuer metadata");
        ValidateJoseHeader(header);
        string? keyId = header["kid"]?.GetValue<string>();
        var keys = metadata.Keys.Where(key => EligibleSigningKey(key, keyId)).ToArray();
        if (keys.Length != 1) throw new Exception("ID token signing key is ambiguous or missing");
        using var rsa = RSA.Create();
        rsa.ImportParameters(new RSAParameters { Modulus = Decode(Required(keys[0]!, "n")), Exponent = Decode(Required(keys[0]!, "e")) });
        if (!rsa.VerifyData(Encoding.ASCII.GetBytes(jwt[0] + "." + jwt[1]), Decode(jwt[2]), HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1)) throw new Exception("ID token validation failed");
        var claims = JsonNode.Parse(Decode(jwt[1]))!;
        _ = Required(claims, "sub");
        // openidconnect 4.0.1 requires iat but does not restrict its value or azp; nbf is an ignored additional claim.
        _ = NumericDate(claims, "iat");
        if (claims["azp"] is not null) _ = Required(claims, "azp");
        var audiences = claims["aud"] is JsonArray array
            ? array.Select(item => item!.GetValue<string>()).ToArray()
            : new[] { Required(claims, "aud") };
        double now = (DateTimeOffset.UtcNow.UtcTicks - DateTime.UnixEpoch.Ticks) / (double)TimeSpan.TicksPerSecond;
        if (Required(claims, "iss") != issuer || audiences.Length == 0 || audiences.Any(value => value != audience)
            || !Equal(Required(claims, "nonce"), nonce) || NumericDate(claims, "exp") <= now)
            throw new Exception("ID token validation failed");
        if (claims["at_hash"] is JsonNode expected)
        {
            var hash = SHA256.HashData(Encoding.UTF8.GetBytes(Required(token, "access_token")));
            if (!Equal(expected.GetValue<string>(), Base64Url(hash[..16]))) throw new Exception("Access token hash mismatch");
        }
    }

    static void ValidateJoseHeader(JsonNode header)
    {
        if (header["typ"] is JsonNode tokenType)
        {
            string normalized = tokenType.GetValue<string>().ToLowerInvariant();
            if (!normalized.Contains('/')) normalized = "application/" + normalized;
            if (normalized is not ("application/jwt" or "application/jose")) throw new Exception("Unsupported ID token type");
        }
        if (header["cty"] is not null || header["crit"] is not null) throw new Exception("Unsupported ID token JOSE headers");
    }

    static bool EligibleSigningKey(JsonNode? node, string? keyId)
    {
        if (node is not JsonObject key) return false;
        return JwkString(key, "kty", out string? type) && type == "RSA"
            && JwkString(key, "kid", out string? id) && (keyId is null || keyId == id)
            && JwkString(key, "use", out string? usage) && (usage is null or "sig")
            && JwkString(key, "alg", out string? algorithm) && (algorithm is null or "RS256");
    }

    static bool JwkString(JsonObject key, string name, out string? value)
    {
        value = null;
        if (key[name] is null) return true;
        return key[name] is JsonValue field && field.TryGetValue<string>(out value);
    }

    static double NumericDate(JsonNode claims, string name)
    {
        if (claims[name] is JsonValue value && value.TryGetValue<double>(out double timestamp) && double.IsFinite(timestamp)) return timestamp;
        throw new Exception($"Invalid ID token {name} claim");
    }

    static void OpenBrowser(string url)
    {
        if (OperatingSystem.IsWindows()) Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        else
        {
            var process = new ProcessStartInfo(OperatingSystem.IsMacOS() ? "open" : "xdg-open") { UseShellExecute = false };
            process.ArgumentList.Add(url);
            Process.Start(process);
        }
    }

    static string? Read(string origin)
    {
        if (OperatingSystem.IsWindows()) return WindowsRead(origin);
        if (OperatingSystem.IsMacOS()) return MacRead(origin);
        if (!OperatingSystem.IsLinux()) throw new PlatformNotSupportedException("OS credential store unavailable; no plaintext fallback is permitted");
        var secret = secret_password_lookup_sync(Schema, IntPtr.Zero, out var error, "service", Service, "username", origin, IntPtr.Zero);
        CheckSecretError(error);
        if (secret == IntPtr.Zero) return null;
        try { return Marshal.PtrToStringUTF8(secret); }
        finally { secret_password_free(secret); }
    }

    static void Write(string origin, string value)
    {
        if (OperatingSystem.IsWindows()) { WindowsWrite(origin, value); return; }
        if (OperatingSystem.IsMacOS()) { MacWrite(origin, value); return; }
        if (!OperatingSystem.IsLinux()) throw new PlatformNotSupportedException("OS credential store unavailable; no plaintext fallback is permitted");
        var ok = secret_password_store_sync(Schema, null, $"keyring:{origin}@{Service}", value, IntPtr.Zero, out var error, "service", Service, "username", origin, IntPtr.Zero);
        CheckSecretError(error);
        if (ok == 0) throw new Exception("Cannot protect login in OS credential store");
    }

    static void Delete(string origin)
    {
        if (OperatingSystem.IsWindows()) { if (!CredDeleteW(Target(origin), 1, 0) && Marshal.GetLastWin32Error() != 1168) throw new Exception("Cannot retire predecessor credential"); return; }
        if (OperatingSystem.IsMacOS()) { MacDelete(origin); return; }
        if (!OperatingSystem.IsLinux()) throw new PlatformNotSupportedException("OS credential store unavailable; no plaintext fallback is permitted");
        secret_password_clear_sync(Schema, IntPtr.Zero, out var error, "service", Service, "username", origin, IntPtr.Zero);
        CheckSecretError(error);
    }

    static string? MacRead(string origin)
    {
        var result = SecKeychainFindGenericPassword(IntPtr.Zero, (uint)Encoding.UTF8.GetByteCount(Service), Service, (uint)Encoding.UTF8.GetByteCount(origin), origin, out var length, out var data, out var item);
        if (result == -25300) return null;
        if (result != 0) throw new Exception($"OS credential store unavailable ({result}); no plaintext fallback is permitted");
        try { var bytes = new byte[length]; Marshal.Copy(data, bytes, 0, bytes.Length); return Encoding.UTF8.GetString(bytes); }
        finally { SecKeychainItemFreeContent(IntPtr.Zero, data); if (item != IntPtr.Zero) CFRelease(item); }
    }

    static void MacWrite(string origin, string value)
    {
        var bytes = Encoding.UTF8.GetBytes(value);
        var result = SecKeychainFindGenericPassword(IntPtr.Zero, (uint)Encoding.UTF8.GetByteCount(Service), Service, (uint)Encoding.UTF8.GetByteCount(origin), origin, out _, out var data, out var item);
        if (result == -25300) result = SecKeychainAddGenericPassword(IntPtr.Zero, (uint)Encoding.UTF8.GetByteCount(Service), Service, (uint)Encoding.UTF8.GetByteCount(origin), origin, (uint)bytes.Length, bytes, out item);
        else if (result == 0)
        {
            SecKeychainItemFreeContent(IntPtr.Zero, data);
            result = SecKeychainItemModifyAttributesAndData(item, IntPtr.Zero, (uint)bytes.Length, bytes);
        }
        if (item != IntPtr.Zero) CFRelease(item);
        if (result != 0) throw new Exception($"Cannot protect login in OS credential store ({result})");
    }

    static void MacDelete(string origin)
    {
        var result = SecKeychainFindGenericPassword(IntPtr.Zero, (uint)Encoding.UTF8.GetByteCount(Service), Service, (uint)Encoding.UTF8.GetByteCount(origin), origin, out _, out var data, out var item);
        if (result == -25300) return;
        if (result != 0) throw new Exception($"OS credential store unavailable ({result})");
        SecKeychainItemFreeContent(IntPtr.Zero, data);
        try { result = SecKeychainItemDelete(item); }
        finally { CFRelease(item); }
        if (result != 0) throw new Exception($"Cannot retire predecessor credential ({result})");
    }

    static IntPtr schema;
    static IntPtr Schema => schema != IntPtr.Zero ? schema : schema = secret_schema_new(Service, 2, "service", 0, "username", 0, IntPtr.Zero);
    static void CheckSecretError(IntPtr error)
    {
        if (error == IntPtr.Zero) return;
        var message = Marshal.PtrToStringUTF8(Marshal.ReadIntPtr(error, 8));
        g_error_free(error);
        throw new Exception("OS credential store unavailable: " + message);
    }

    static string Target(string origin) => $"{origin}.{Service}";
    static string? WindowsRead(string origin)
    {
        if (!CredReadW(Target(origin), 1, 0, out var pointer))
        {
            if (Marshal.GetLastWin32Error() == 1168) return null;
            throw new Exception("OS credential store unavailable; no plaintext fallback is permitted");
        }
        try { var value = Marshal.PtrToStructure<WinCredential>(pointer); var bytes = new byte[value.BlobSize]; Marshal.Copy(value.Blob, bytes, 0, bytes.Length); return Encoding.Unicode.GetString(bytes); }
        finally { CredFree(pointer); }
    }

    static void WindowsWrite(string origin, string value)
    {
        string? userName = origin, comment = null, targetAlias = null;
        if (CredReadW(Target(origin), 1, 0, out var existing))
        {
            try
            {
                var previous = Marshal.PtrToStructure<WinCredential>(existing);
                userName = previous.UserName;
                comment = previous.Comment;
                targetAlias = previous.TargetAlias;
            }
            finally { CredFree(existing); }
        }
        var bytes = Encoding.Unicode.GetBytes(value);
        var pointer = Marshal.AllocHGlobal(bytes.Length);
        try
        {
            Marshal.Copy(bytes, 0, pointer, bytes.Length);
            var credential = new WinCredential { Type = 1, TargetName = Target(origin), BlobSize = (uint)bytes.Length, Blob = pointer, Persist = CredentialPersistEnterprise, UserName = userName, Comment = comment, TargetAlias = targetAlias };
            if (!CredWriteW(ref credential, 0)) throw new Exception("Cannot protect login in OS credential store");
        }
        finally { Marshal.FreeHGlobal(pointer); }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct WinCredential
    {
        public uint Flags;
        public uint Type;
        public string? TargetName;
        public string? Comment;
        public long LastWritten;
        public uint BlobSize;
        public IntPtr Blob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        public string? TargetAlias;
        public string? UserName;
    }

    const string Security = "/System/Library/Frameworks/Security.framework/Security";
    [DllImport(Security)] static extern int SecKeychainFindGenericPassword(IntPtr keychain, uint serviceLength, [MarshalAs(UnmanagedType.LPUTF8Str)] string service, uint accountLength, [MarshalAs(UnmanagedType.LPUTF8Str)] string account, out uint passwordLength, out IntPtr password, out IntPtr item);
    [DllImport(Security)] static extern int SecKeychainAddGenericPassword(IntPtr keychain, uint serviceLength, [MarshalAs(UnmanagedType.LPUTF8Str)] string service, uint accountLength, [MarshalAs(UnmanagedType.LPUTF8Str)] string account, uint passwordLength, byte[] password, out IntPtr item);
    [DllImport(Security)] static extern int SecKeychainItemModifyAttributesAndData(IntPtr item, IntPtr attributes, uint length, byte[] data);
    [DllImport(Security)] static extern int SecKeychainItemFreeContent(IntPtr attributes, IntPtr data);
    [DllImport(Security)] static extern int SecKeychainItemDelete(IntPtr item);
    [DllImport("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")] static extern void CFRelease(IntPtr value);
    [DllImport("libc", SetLastError = true)] static extern int flock(int fd, int operation);
    [DllImport("libsecret-1.so.0", CallingConvention = CallingConvention.Cdecl)] static extern IntPtr secret_schema_new([MarshalAs(UnmanagedType.LPUTF8Str)] string name, int flags, [MarshalAs(UnmanagedType.LPUTF8Str)] string attr1, int type1, [MarshalAs(UnmanagedType.LPUTF8Str)] string attr2, int type2, IntPtr end);
    [DllImport("libsecret-1.so.0", CallingConvention = CallingConvention.Cdecl)] static extern IntPtr secret_password_lookup_sync(IntPtr schema, IntPtr cancellable, out IntPtr error, [MarshalAs(UnmanagedType.LPUTF8Str)] string attr1, [MarshalAs(UnmanagedType.LPUTF8Str)] string val1, [MarshalAs(UnmanagedType.LPUTF8Str)] string attr2, [MarshalAs(UnmanagedType.LPUTF8Str)] string val2, IntPtr end);
    [DllImport("libsecret-1.so.0", CallingConvention = CallingConvention.Cdecl)] static extern int secret_password_store_sync(IntPtr schema, [MarshalAs(UnmanagedType.LPUTF8Str)] string? collection, [MarshalAs(UnmanagedType.LPUTF8Str)] string label, [MarshalAs(UnmanagedType.LPUTF8Str)] string password, IntPtr cancellable, out IntPtr error, [MarshalAs(UnmanagedType.LPUTF8Str)] string attr1, [MarshalAs(UnmanagedType.LPUTF8Str)] string val1, [MarshalAs(UnmanagedType.LPUTF8Str)] string attr2, [MarshalAs(UnmanagedType.LPUTF8Str)] string val2, IntPtr end);
    [DllImport("libsecret-1.so.0", CallingConvention = CallingConvention.Cdecl)] static extern int secret_password_clear_sync(IntPtr schema, IntPtr cancellable, out IntPtr error, [MarshalAs(UnmanagedType.LPUTF8Str)] string attr1, [MarshalAs(UnmanagedType.LPUTF8Str)] string val1, [MarshalAs(UnmanagedType.LPUTF8Str)] string attr2, [MarshalAs(UnmanagedType.LPUTF8Str)] string val2, IntPtr end);
    [DllImport("libsecret-1.so.0")] static extern void secret_password_free(IntPtr value);
    [DllImport("libglib-2.0.so.0")] static extern void g_error_free(IntPtr error);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credential);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredWriteW(ref WinCredential credential, uint flags);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredDeleteW(string target, uint type, uint flags);
    [DllImport("advapi32.dll")] static extern void CredFree(IntPtr credential);
}
