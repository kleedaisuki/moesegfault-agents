using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using ZstdSharp;
using ZstdSharp.Unsafe;

namespace Magents;

internal sealed class PrivateOutput : IDisposable
{
    private readonly string destination;
    private readonly string temporary;
    private bool finished;
    public FileStream Stream { get; }
    public PrivateOutput(string destination, bool binary)
    {
        this.destination = destination;
        if (destination == "-" && binary && !Console.IsOutputRedirected)
            throw new Exception("Refusing binary output to a terminal; choose --output FILE or pipe stdout");
        if (destination != "-" && Exists(destination)) throw new Exception("Output already exists; choose a new filename");
        var directory = destination == "-" ? Path.GetTempPath() : Path.GetDirectoryName(Path.GetFullPath(destination))!;
        temporary = Path.Combine(directory, $".magents-{Guid.NewGuid():N}");
        var options = new FileStreamOptions { Access = FileAccess.ReadWrite, Mode = FileMode.CreateNew, Share = FileShare.None, Options = FileOptions.Asynchronous };
        if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        Stream = new FileStream(temporary, options);
    }
    private static bool Exists(string path)
    {
        try { _ = File.GetAttributes(path); return true; }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
    }
    public async Task Finish()
    {
        await Stream.FlushAsync();
        if (destination == "-")
        {
            Stream.Position = 0;
            var stdout = Console.OpenStandardOutput();
            await Stream.CopyToAsync(stdout); await stdout.FlushAsync(); Stream.Dispose(); File.Delete(temporary);
        }
        else
        {
            Stream.Flush(true); Stream.Dispose();
            try { File.Move(temporary, destination, false); }
            catch (IOException e) { throw new Exception("Cannot publish output without overwriting a file", e); }
        }
        finished = true;
    }
    public void Dispose()
    {
        Stream.Dispose();
        if (!finished) File.Delete(temporary);
    }
}

internal static class Download
{
    internal const long MaxArchiveBytes = 256L * 1024 * 1024;
    private const long MaxFileBytes = 512L * 1024 * 1024;
    private const long MaxExpandedBytes = MaxFileBytes + 100_000L * 8192 + 16 * 1024 * 1024;
    private const int MaxEntries = 100_001;
    public static async Task WriteBytes(string destination, byte[] bytes)
    {
        using var output = new PrivateOutput(destination, false);
        await output.Stream.WriteAsync(bytes); await output.Finish();
    }
    public static Task Transcript(Api api, string id, string format, string destination) =>
        api.Download($"/v1/sessions/{id}/export?format={format}", destination, 64L * 1024 * 1024);
    public static Task Workspace(Api api, string id, string destination) =>
        api.Download($"/v1/sessions/{id}/workspace/archive", destination, MaxArchiveBytes, true);
    public static async Task WorkspaceFile(Api api, string id, string selected, string destination)
    {
        ValidateSelector(selected);
        using var output = new PrivateOutput(destination, true);
        using var archive = new PrivateOutput(destination == "-" ? "-" : Path.Combine(Path.GetDirectoryName(Path.GetFullPath(destination))!, $".magents-archive-{Guid.NewGuid():N}"), false);
        await api.DownloadTo($"/v1/sessions/{id}/workspace/archive", archive.Stream, MaxArchiveBytes, true);
        archive.Stream.Position = 0;
        ExtractFile(archive.Stream, selected, output.Stream);
        await output.Finish();
    }
    internal static void ValidateSelector(string path)
    {
        if (path.Length == 0 || path.IndexOfAny(['\\', ':', '\0']) >= 0 || path.Split('/').Any(p => p is "" or "." or "..") || Path.IsPathRooted(path))
            throw new Exception("Workspace path must be a normalized relative file path, not a link or archive metadata");
    }
    internal static void ExtractFile(Stream source, string selected, Stream destination)
    {
        ValidateSelector(selected);
        using var decoder = new DecompressionStream(source, leaveOpen: true);
        decoder.SetParameter(ZSTD_dParameter.ZSTD_d_windowLogMax, 23);
        long expanded = 0; int rawHeaders = 0; int entries = 0;
        var header = new byte[512]; var buffer = new byte[65536];
        string? longName = null;
        JsonObject? manifest = null; string? selectedHash = null; long selectedSize = 0;
        while (true)
        {
            ReadExactly(decoder, header, ref expanded);
            if (header.All(b => b == 0)) break;
            if (++rawHeaders > MaxEntries * 3) throw new Exception("Workspace archive exceeds raw header limit");
            var checksum = Number(header.AsSpan(148, 8));
            long actual = 0; for (var i = 0; i < 512; i++) actual += i is >= 148 and < 156 ? 32 : header[i];
            if (checksum != actual) throw new Exception("Workspace tar header checksum mismatch");
            var size = Number(header.AsSpan(124, 12));
            var kind = header[156];
            var allowed = kind switch { (byte)'L' or (byte)'K' => size <= 65536, (byte)'0' or 0 => size <= MaxFileBytes, (byte)'2' or (byte)'5' or (byte)'6' => size == 0, _ => false };
            if (!allowed) throw new Exception("Unsupported workspace tar entry type or size");
            if (kind is (byte)'L' or (byte)'K')
            {
                var extension = new byte[checked((int)size)]; ReadExactly(decoder, extension, ref expanded); SkipPadding(decoder, size, ref expanded);
                if (kind == (byte)'L') longName = Text(extension);
                continue;
            }
            if (++entries > MaxEntries) throw new Exception("Workspace archive exceeds entry limit");
            if (manifest != null) throw new Exception("Workspace manifest must be the final archive entry");
            var name = longName ?? Text(header.AsSpan(0, 100)); longName = null;
            if (header.AsSpan(257, 6).SequenceEqual("ustar\0"u8) && Text(header.AsSpan(345, 155)) is { Length: > 0 } prefix) name = prefix + "/" + name;
            var regular = kind is 0 or (byte)'0';
            if (name == ".magents-manifest.json")
            {
                if (!regular || size > 16 * 1024 * 1024) throw new Exception("Invalid workspace manifest entry");
                var bytes = new byte[checked((int)size)]; ReadExactly(decoder, bytes, ref expanded);
                try { manifest = JsonNode.Parse(bytes) as JsonObject; } catch (System.Text.Json.JsonException e) { throw new Exception("Invalid workspace manifest", e); }
                if (manifest == null || manifest.Any(p => p.Key is not ("version" or "entries")) || manifest["version"]?.GetValue<int>() != 1 || manifest["entries"] is not JsonObject records || records.Count >= MaxEntries)
                    throw new Exception("Unsupported workspace manifest version or entry count");
                ValidateManifest(records);
            }
            else if (name == "data/" + selected)
            {
                if (selectedHash != null || !regular) throw new Exception("Selected workspace path is duplicated or is not a regular file");
                using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256); long left = size;
                while (left > 0)
                {
                    var count = (int)Math.Min(left, buffer.Length); ReadExactly(decoder, buffer.AsSpan(0, count), ref expanded);
                    destination.Write(buffer, 0, count); hash.AppendData(buffer, 0, count); left -= count;
                }
                selectedSize = size; selectedHash = Convert.ToHexStringLower(hash.GetHashAndReset());
            }
            else Skip(decoder, size, ref expanded);
            SkipPadding(decoder, size, ref expanded);
        }
        while (true)
        {
            var count = decoder.Read(buffer); if (count == 0) break;
            expanded += count; CheckExpanded(expanded);
        }
        if (selectedHash == null) throw new Exception("Workspace file not found in the committed snapshot");
        if (manifest == null) throw new Exception("Workspace snapshot is missing its final manifest");
        var key = Convert.ToHexStringLower(Encoding.UTF8.GetBytes(selected));
        var record = manifest["entries"]?[key] as JsonObject ?? throw new Exception("Selected workspace file is missing from the manifest");
        if (record["directory"]!.GetValue<bool>() || record["fifo"]?.GetValue<bool>() == true || record["target"] != null || record["size"]!.GetValue<long>() != selectedSize || record["sha256"]!.GetValue<string>() != selectedHash)
            throw new Exception("Selected workspace file does not match its manifest receipt");
    }
    private static void ValidateManifest(JsonObject entries)
    {
        foreach (var item in entries)
        {
            if (item.Value is not JsonObject record || record.Any(p => p.Key is not ("size" or "sha256" or "directory" or "fifo" or "target")) || record["size"] is not JsonValue size || !size.TryGetValue<ulong>(out _) || record["sha256"] is not JsonValue hash || !hash.TryGetValue<string>(out _) || record["directory"] is not JsonValue directory || !directory.TryGetValue<bool>(out _))
                throw new Exception("Invalid workspace manifest");
            if (record["fifo"] != null && (record["fifo"] is not JsonValue fifo || !fifo.TryGetValue<bool>(out _))) throw new Exception("Invalid workspace manifest");
            if (record["target"] != null && (record["target"] is not JsonValue target || !target.TryGetValue<string>(out _))) throw new Exception("Invalid workspace manifest");
        }
    }
    private static string Text(ReadOnlySpan<byte> bytes)
    { var end = bytes.IndexOf((byte)0); return new UTF8Encoding(false, true).GetString(end < 0 ? bytes : bytes[..end]); }
    private static long Number(ReadOnlySpan<byte> bytes)
    {
        if ((bytes[0] & 128) != 0)
        {
            long value = bytes[0] & 127;
            foreach (var b in bytes[1..]) value = checked(value * 256 + b);
            return value;
        }
        var text = Encoding.ASCII.GetString(bytes).Trim('\0', ' ');
        if (text.Length == 0) return 0;
        long number = 0; foreach (var c in text) { if (c < '0' || c > '7') throw new Exception("Invalid workspace tar size"); number = checked(number * 8 + c - '0'); }
        return number;
    }
    private static void ReadExactly(Stream input, Span<byte> bytes, ref long expanded)
    { input.ReadExactly(bytes); expanded += bytes.Length; CheckExpanded(expanded); }
    private static void CheckExpanded(long expanded)
    { if (expanded > MaxExpandedBytes) throw new Exception("Workspace archive exceeds expanded download limit"); }
    private static void SkipPadding(Stream source, long size, ref long expanded) => Skip(source, (512 - size % 512) % 512, ref expanded);
    private static void Skip(Stream source, long size, ref long expanded)
    {
        Span<byte> scratch = stackalloc byte[8192];
        while (size > 0) { var count = (int)Math.Min(size, scratch.Length); ReadExactly(source, scratch[..count], ref expanded); size -= count; }
    }
}
