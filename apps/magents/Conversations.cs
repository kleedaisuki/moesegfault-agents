namespace Magents;

internal static class Conversations
{
    public static async Task Execute(Api api, Args args)
    {
        string command = args.Require(0);
        if (command == "create")
        {
            await api.ResponseOperation("/v1/conversations", Helpers.ReadJson(args.Require(1)), args.Option("idempotency-key"));
            return;
        }
        string path = "/v1/conversations/" + Helpers.Segment(args.Require(1));
        switch (command)
        {
            case "show":
                await api.ResponseObject("GET", path);
                break;
            case "update":
                await api.ResponseOperation(path, Helpers.ReadJson(args.Require(2)));
                break;
            case "delete":
                await api.ResponseObject("DELETE", path);
                break;
            case "purge":
                await api.ResponseObject("POST", path + "/purge");
                break;
            case "items":
                await Items(api, path + "/items", args.Slice(2));
                break;
            default:
                throw new ArgumentException($"Unknown conversations command '{command}'");
        }
    }

    private static async Task Items(Api api, string path, Args args)
    {
        string command = args.Require(0);
        switch (command)
        {
            case "list":
                string order = args.Option("order", "desc")!;
                if (order is not ("asc" or "desc")) throw new ArgumentException("order must be 'asc' or 'desc'");
                await api.ResponseObject("GET", path + "?" + Space.PageQuery(args) + "&order=" + order);
                break;
            case "show":
                await api.ResponseObject("GET", path + "/" + Helpers.Segment(args.Require(1)));
                break;
            case "create":
                await api.ResponseOperation(path, Helpers.ReadJson(args.Require(1)));
                break;
            case "delete":
                await api.ResponseObject("DELETE", path + "/" + Helpers.Segment(args.Require(1)));
                break;
            default:
                throw new ArgumentException($"Unknown conversation items command '{command}'");
        }
    }
}
