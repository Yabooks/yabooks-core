const { api, ok, unique } = require("./support/helpers.js");

describe("tax numbers of identities", () =>
{
    let path;
    const taxNumbers = async () => (await ok("GET", path)).tax_numbers;
    beforeEach(async () => path = `/api/v1/identities/${(await ok("POST", "/api/v1/organizations", { full_name: "Tax Ltd" }))._id}`);

    test("can be added, replaced and removed with keys containing dots", async () =>
    {
        await ok("POST", `${path}/tax_numbers`, { key: "at.tin", value: "12 345/6789" });
        await ok("POST", `${path}/tax_numbers`, { key: "at.vat", value: "ATU1" });
        await ok("POST", `${path}/tax_numbers`, { key: "AT-UID", value: "$full_name" });
        const updated = await ok("POST", `${path}/tax_numbers`, { key: "at.vat", value: "ATU2" });

        // stored as flat keys, and values are never evaluated as expressions
        const expected = { "at.tin": "12 345/6789", "at.vat": "ATU2", "AT-UID": "$full_name" };
        expect(updated.tax_numbers).toEqual(expected);
        expect(await taxNumbers()).toEqual(expected);

        await ok("DELETE", `${path}/tax_numbers/at.tin`);
        await ok("DELETE", `${path}/tax_numbers/AT-UID`);
        await ok("DELETE", `${path}/tax_numbers/not.existing`);
        expect(await taxNumbers()).toEqual({ "at.vat": "ATU2" });
    });

    test("can be searched by key and value", async () =>
    {
        const value = unique();
        const { _id } = await ok("POST", `${path}/tax_numbers`, { key: "au.abn", value });

        const { data } = await ok("GET", `/api/v1/identities/tax_numbers?tax_numbers.k=au.abn&tax_numbers.v=${value}`);
        expect(data).toHaveLength(1);
        expect(data[0]).toMatchObject({ _id, tax_numbers: [ { k: "au.abn", v: value } ] });
    });

    test("are rejected if a key is malformed or a value is not a string", async () =>
    {
        for(let key of [ "", ".", "at.", ".tin", "at..tin", "$at", "at tin", { $ne: 1 } ])
            expect((await api("POST", `${path}/tax_numbers`, { key, value: "1" })).status).toBe(400);

        for(let value of [ undefined, null, 1, { tin: "1" }, [ "1" ] ])
            expect((await api("POST", `${path}/tax_numbers`, { key: "at.tin", value })).status).toBe(400);

        expect(await taxNumbers()).toBeUndefined();
    });

    test("are flat when creating or updating whole identities", async () =>
    {
        const person = await ok("POST", "/api/v1/individuals", { first_name: "A", last_name: "B", tax_numbers: { "at.tin": "1" } });
        expect(person.tax_numbers).toEqual({ "at.tin": "1" });

        const organization = path.replace("identities", "organizations");
        await ok("PATCH", organization, { tax_numbers: { "at.tin": "1", "au.abn": "2" } });

        for(let tax_numbers of [ { at: { tin: "1" } }, { "at.tin": 1 }, [ "1" ], "1" ])
        {
            expect((await api("PATCH", organization, { tax_numbers })).status).toBe(400);
            expect((await api("PATCH", `/api/v1/individuals/${person._id}`, { tax_numbers })).status).toBe(400);
            expect((await api("POST", "/api/v1/organizations", { full_name: "Nested Ltd", tax_numbers })).status).toBe(400);
        }
        expect(await taxNumbers()).toEqual({ "at.tin": "1", "au.abn": "2" });

        // null clears them, and new ones can be added afterwards
        await ok("PATCH", organization, { tax_numbers: null });
        await ok("POST", `${path}/tax_numbers`, { key: "at.tin", value: "3" });
        expect(await taxNumbers()).toEqual({ "at.tin": "3" });
    });

    test("respond with 404 for unknown identities", async () =>
    {
        const unknown = "/api/v1/identities/000000000000000000000000/tax_numbers";
        expect((await api("POST", unknown, { key: "at.tin", value: "1" })).status).toBe(404);
        expect((await api("DELETE", `${unknown}/at.tin`)).status).toBe(404);
    });
});
