const { ok, setupBusiness, unique } = require("./support/helpers.js");

// see apps.test.js for the totals of apps and notifications
test("the total counts all cost centers, not just those of the page", async () =>
{
    const { id } = await setupBusiness("Totals business");
    for(let i = 0; i < 3; ++i)
        await ok("POST", `/api/v1/businesses/${id}/cost-centers`, { display_number: `${i}`, display_name: unique() });
    for(let skip of [ 0, 3, 10 ])
        expect((await ok("GET", `/api/v1/businesses/${id}/cost-centers?skip=${skip}&limit=2`)).total).toBe(4);
});
