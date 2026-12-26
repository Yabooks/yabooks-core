const mongoose = require("../services/connector.js"), fetch = require("node-fetch");
const registerAuditLog = require("../services/audit-log.js");

// currency exchange rate model
const FxRate = mongoose.model("FxRate", (function()
{
    const schemaDefinition = (
    {
        currency: { type: String, required: true },
        date: { type: Date, required: true },
        rate: { type: mongoose.Schema.Types.Decimal128, nullable: true }
    });

    let schema = new mongoose.Schema(schemaDefinition, { id: false });
    schema.index({ currency: 1, date: 1 });
    registerAuditLog(schema, "FxRate");
    return schema;
})());

async function getConversionRate(baseCurrency, targetCurrency, date)
{
    if(baseCurrency == targetCurrency)
        return 1.0;

    if(baseCurrency == "EUR")
        return await getEuroConversionRate(targetCurrency, date);

    if(targetCurrency == "EUR")
        return 1.0 / await getEuroConversionRate(baseCurrency, date);

    // rates are units of a currency per euro: base -> EUR divides by the one of base, EUR -> target multiplies by the one of target
    return await getEuroConversionRate(targetCurrency, date) / await getEuroConversionRate(baseCurrency, date);
}

async function getEuroConversionRate(currency, date)
{
    if(!currency || !(/^[A-Z]{3}$/).test(currency))
        throw `${currency} is not a valid ISO currency code`;

    if(!date || !new Date(date).getTime())
        throw `invalid date ${date}`;

    if(new Date(date) > new Date())
        throw "cannot get currency exchange rate for a date in the future";

    try
    {
        let rate = undefined;
        date = new Date(date).toISOString().substring(0, 10);

        // check if conversion rate is already stored in the database
        const cached_value = await FxRate.findOne({ currency, date: new Date(date) }).lean();
        if(cached_value)
            rate = cached_value.rate ? parseFloat(cached_value.rate.toString()) : null; // decimals cannot be calculated with

        if(rate === undefined)
        {
            // https://data.ecb.europa.eu/help/api/data
            const response = await fetch(`https://data-api.ecb.europa.eu/service/data/EXR/D.${currency}.EUR.SP00.A` +
                `?format=jsondata&startPeriod=${date}&endPeriod=${date}`);

            if(response?.headers?.get("content-length") === "0") // no value available for date
                rate = null;
            else
            {
                let body = await response.json();
                let data = body.dataSets[0].series["0:0:0:0:0"].observations;
                rate = data[Object.keys(data)[0]][0];
            }

            // cache value in database; that there is none is only final after some days, as rates are published with a delay
            if(rate !== null || Date.now() - new Date(date) > 7 * 24 * 60 * 60 * 1000)
                await new FxRate({ currency, date, rate }).save();
        }

        if(rate === null) // if no exchange rate is available for the requested date, use the value of the day before
        {
            date = new Date(date);
            date.setDate(date.getDate() - 1);

            if(!date || !date.getTime() || date.getFullYear() < 1999)
                throw "cannot get exchange rate for dates before 1999";

            return await getEuroConversionRate(currency, date);
        }

        return rate;
    }
    catch(x)
    {
        throw new Error(`could not get conversion rate for ${currency} on ${date}`, { cause: x });
    }
}

module.exports = { FxRate, getConversionRate };
