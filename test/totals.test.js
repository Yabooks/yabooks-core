const { ok, setupBusiness, unique } = require("./support/helpers.js");

describe("the total counts all records, not just those of the page", () =>
{
    let userId;
    beforeAll(async () => userId = (await ok("GET", "/api/v1/users?email=admin@yabooks.test")).data[0]._id);

    test("cost centers", async () =>
    {
        const { id } = await setupBusiness("Totals business");
        for(let i = 0; i < 3; ++i)
            await ok("POST", `/api/v1/businesses/${id}/cost-centers`, { display_number: `${i}`, display_name: unique() });
        for(let skip of [ 0, 3, 10 ])
            expect((await ok("GET", `/api/v1/businesses/${id}/cost-centers?skip=${skip}&limit=2`)).total).toBe(4);
    });

    test.each([
        [ "/api/v1/notifications", () => ({ title: unique(), user: userId }) ],
        [ "/api/v1/apps", () => ({ bundle_id: `test.${unique()}`, name: "Test", role: "admin" }) ]
    ])("%s", async (path, body) =>
    {
        const { total: before } = await ok("GET", `${path}?limit=1000`);
        for(let i = 0; i < 3; ++i)
            await ok("POST", path, body());

        const page = await ok("GET", `${path}?limit=2`);
        expect(page.data).toHaveLength(2);
        expect(page.total).toBe(before + 3);
    });
});
