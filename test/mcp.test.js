const { api, ok, setupBusiness } = require("./support/helpers.js");

const rpc = (method, params, as) => api("POST", "/api/v1/mcp", { jsonrpc: "2.0", id: 1, method, params }, as);

describe("MCP server for other agents", () =>
{
    test("requires a token and the permission to use YaCob", async () =>
    {
        expect((await rpc("ping", {}, "none")).status).toBe(401);
        expect((await rpc("ping", {}, "nobody")).status).toBe(403);
        expect((await api("POST", "/api/v1/mcp/tokens", {}, "nobody")).status).toBe(403);
        expect((await api("GET", "/api/v1/mcp")).status).toBe(405);
    });

    test("negotiates the protocol version and answers no notifications", async () =>
    {
        expect((await rpc("initialize", { protocolVersion: "2025-03-26" })).body.result.protocolVersion).toBe("2025-03-26");
        expect((await rpc("initialize", { protocolVersion: "1999-01-01" })).body.result.protocolVersion).toBe("2025-06-18");
        expect((await api("POST", "/api/v1/mcp", { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
        expect((await rpc("unknown")).body.error.code).toBe(-32601);
        expect((await api("POST", "/api/v1/mcp", {})).body.error.code).toBe(-32600);
    });

    test("an agent can use the API with its token, but not extend its access", async () =>
    {
        const business = await setupBusiness("MCP business");
        const { token } = await ok("POST", "/api/v1/mcp/tokens", {});
        const asAgent = async (path, body) =>
        {
            const res = await fetch(process.env.YABOOKS_TEST_URL + path, { method: "POST", body: JSON.stringify(body),
                headers: { "content-type": "application/json", authorization: `Bearer ${token}` } });
            return { status: res.status, body: await res.json() };
        };
        const call = async (method, params) => (await asAgent("/api/v1/mcp", { jsonrpc: "2.0", id: 1, method, params })).body;

        const { tools } = (await call("tools/list")).result;
        expect(tools.every(tool => /^[\w-]{1,64}$/.test(tool.name) && tool.inputSchema.type === "object")).toBe(true);
        expect(tools.filter(tool => /session|oauth|mcp|yacob/i.test(tool.name)).map(tool => tool.name)).toEqual([]);

        const read = tools.find(tool => /GET.*businesses.*id$/i.test(tool.name));
        expect(read.annotations.readOnlyHint).toBe(true);
        expect(tools.find(tool => /PATCH.*businesses/i.test(tool.name)).annotations.readOnlyHint).toBe(false);

        const found = (await call("tools/call", { name: read.name, arguments: { id: business.id } })).result;
        expect(found.isError).toBe(false);
        expect(JSON.parse(found.content[0].text).name).toBe("MCP business");
        expect((await call("tools/call", { name: "toString" })).error.code).toBe(-32602);

        expect((await asAgent("/api/v1/mcp/tokens", {})).status).toBe(403);
        expect((await asAgent("/api/v1/session/handoff", {})).status).toBe(403);
    });
});
