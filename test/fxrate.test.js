// the rates of the ECB are not requested, and no database is needed for them
jest.mock("../services/connector.js", () => require("mongoose"));
jest.mock("node-fetch", () => jest.fn());

const fetch = require("node-fetch"), { FxRate, getConversionRate } = require("../models/fxrate.js");

const perEuro = { USD: 1.1, GBP: 0.85 }, date = "2024-05-02";

// as the ECB responds: without a content-length header, and with an empty body if there is no rate
const respond = (text) => ({ ok: true, headers: { get: () => null }, text: async () => text });

beforeEach(() =>
{
    jest.spyOn(FxRate, "findOne").mockReturnValue({ lean: async () => null });
    jest.spyOn(FxRate.prototype, "save").mockResolvedValue();
    fetch.mockImplementation(async (url) =>
    {
        const rate = perEuro[url.match(/D\.([A-Z]{3})\.EUR/)[1]];
        return respond(JSON.stringify({ dataSets: [ { series: { "0:0:0:0:0": { observations: { 0: [ rate ] } } } } ] }));
    });
});

test.each([
    [ "EUR", "EUR", 1 ],
    [ "EUR", "USD", 1.1 ],
    [ "USD", "EUR", 1 / 1.1 ],
    [ "USD", "GBP", 0.85 / 1.1 ],
    [ "GBP", "USD", 1.1 / 0.85 ]
])("one %s in %s", async (base, target, expected) =>
{
    expect(await getConversionRate(base, target, date)).toBeCloseTo(expected, 10);
});

test("stored rates are not requested again", async () =>
{
    fetch.mockClear();
    FxRate.findOne.mockImplementation(({ currency }) => ({ lean: async () => ({ rate: { toString: () => String(perEuro[currency]) } }) }));

    expect(await getConversionRate("USD", "GBP", date)).toBeCloseTo(0.85 / 1.1, 10);
    expect(fetch).not.toHaveBeenCalled();
});

test("the latest rate before is used for days without one", async () =>
{
    const published = fetch.getMockImplementation();
    fetch.mockClear();
    fetch.mockImplementation(async (url) => url.includes("startPeriod=2024-05-03") ? published(url) : respond(""));

    expect(await getConversionRate("EUR", "USD", "2024-05-05")).toBeCloseTo(1.1, 10); // a Sunday
    expect(fetch).toHaveBeenCalledTimes(3);
});

test("currencies no longer quoted are not searched for endlessly", async () =>
{
    fetch.mockClear();
    fetch.mockImplementation(async () => respond(""));

    await expect(getConversionRate("EUR", "USD", date)).rejects.toThrow("could not get conversion rate");
    expect(fetch.mock.calls.length).toBeLessThan(20);
});
