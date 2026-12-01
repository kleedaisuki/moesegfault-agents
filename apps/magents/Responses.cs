using System.Text.Json.Nodes;

namespace Magents;

internal static class Responses
{
    public static async Task Execute(Api api, Args args)
    {
        string command = args.Require(0);
        switch (command)
        {
            case "count":
                await api.ResponseOperation("/v1/responses/input_tokens", ReadObject(args.Require(1)));
                break;
            case "compact":
                await api.ResponseOperation("/v1/responses/compact", ReadObject(args.Require(1)), args.Option("idempotency-key"));
                break;
            case "create":
            {
                JsonObject body = ReadObject(args.Require(1));
                if (args.Flag("stream")) body["stream"] = true;
                await api.CreateResponse(body, args.Flag("events"), args.Option("idempotency-key"), Session(args));
                break;
            }
            case "run":
            {
                JsonObject body = new()
                {
                    ["model"] = args.Require(1),
                    ["input"] = args.Require(2),
                    ["stream"] = args.Flag("stream"),
                    ["background"] = args.Flag("background")
                };
                if (args.Option("previous") is string previous)
                    body["previous_response_id"] = Helpers.Segment(previous);
                await api.CreateResponse(body, args.Flag("events"), args.Option("idempotency-key"), Session(args));
                break;
            }
            case "show":
            {
                string path = Path(args.Require(1));
                if (!args.Flag("stream"))
                {
                    await api.ResponseObject("GET", path);
                    break;
                }
                path += "?stream=true";
                if (args.Option("starting-after") is string after)
                {
                    if (!ulong.TryParse(after, System.Globalization.NumberStyles.AllowLeadingSign, System.Globalization.CultureInfo.InvariantCulture, out ulong sequence))
                        throw new ArgumentException("starting-after must be an unsigned 64-bit integer");
                    path += $"&starting_after={sequence}";
                }
                await api.RetrieveResponseStream(path, args.Flag("events"));
                break;
            }
            case "cancel":
                await api.ResponseObject("POST", Path(args.Require(1)) + "/cancel");
                break;
            case "delete":
                await api.ResponseObject("DELETE", Path(args.Require(1)));
                break;
            case "inputs":
                await api.ResponseObject("GET", Path(args.Require(1)) + "/input_items?" + Space.PageQuery(args));
                break;
            default:
                throw new ArgumentException($"Unknown responses command '{command}'");
        }
    }

    private static JsonObject ReadObject(string file) => Helpers.ReadJson(file) as JsonObject
        ?? throw new ArgumentException("Responses request must be a JSON object");

    private static string? Session(Args args) => args.Option("session") is string id ? Helpers.Segment(id) : null;
    private static string Path(string id) => "/v1/responses/" + Helpers.Segment(id);
}
