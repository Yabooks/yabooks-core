/**
 * looks for records that were stored before the checks preventing them existed; only reads from the database, never
 * changes anything: node scripts/check-data.js (with the same environment variables as the server)
 */
const { MongoClient } = require("mongoose").mongo, { mongoUri } = require("../services/mongo-uri.js");
const { assertBalanced } = require("../services/document-references.js");

const key = (id) => String(id ?? ""), number = (value) => parseFloat(value?.toString() ?? "0");

/** resolves to the findings as { [title]: [ text ] }, given the native database */
async function checkData(db)
{
    const findings = (
    {
        "Posted documents that do not balance": [],
        "Ledger transactions canceled more than once": [],
        "Cancelations not reversing the amount in foreign currency": [],
        "References to records of another business, or missing ones": [],
        "Suspicious configuration databases of apps": [],
        "Business partners that are not identities": []
    });
    const [ unbalanced, repeated, currencies, references, configs, partners ] = Object.values(findings);

    const load = async (collection, fields) => new Map((await db.collection(collection).find({}, { projection: fields }).toArray()).map(record => [ key(record._id), record ]));
    const [ accounts, assets, costCenters, identities, businesses ] = await Promise.all([ load("ledgeraccounts", { business: 1, business_partner: 1, display_number: 1 }),
        load("assets", { business: 1 }), load("costcenters", { business: 1 }), load("identities", { _id: 1 }), load("businesses", { owner: 1, name: 1 }) ]);

    const checkPartner = (id, where) =>
    {
        if(id && !identities.has(key(id)))
            partners.push(`${where}: ${id} ${businesses.has(key(id)) ? `is the business "${businesses.get(key(id)).name}"` : "does not exist"}`);
    };

    for(let account of accounts.values())
        checkPartner(account.business_partner, `ledger account ${account._id} (${account.display_number})`);
    for(let business of businesses.values())
        checkPartner(business.owner, `owner of business ${business._id} (${business.name})`);

    const documents = () => db.collection("documents").find({ $or: [ { "ledger_transactions.0": { $exists: true } }, { "cost_transactions.0": { $exists: true } }, { business_partner: { $ne: null } } ] },
        { projection: { name: 1, business: 1, posted: 1, business_partner: 1, ledger_transactions: 1, cost_transactions: 1 } });

    // ledger transactions may be referred to by any other document, so they are collected first
    const transactions = new Map();
    for await (let doc of documents())
        for(let tx of doc.ledger_transactions ?? [])
            transactions.set(key(tx._id), { business: doc.business, currency: tx.alternate_currency_amount, currency2: tx.alternate_currency2_amount });

    const cancelations = new Map();
    for await (let doc of documents())
    {
        const where = `document ${doc._id} (${doc.name ?? "unnamed"})`;
        const check = (kind, records, id) =>
        {
            if(id && doc.business && key(records.get(key(id))?.business) !== key(doc.business))
                references.push(`${where}: ${kind} ${id} ${records.has(key(id)) ? `belongs to business ${records.get(key(id)).business}` : "does not exist"}`);
        };

        if(doc.posted)
            try { assertBalanced(doc); }
            catch(x) { unbalanced.push(`${where}: ${x.message}`); }

        checkPartner(doc.business_partner, where);
        for(let tx of doc.cost_transactions ?? [])
            check("cost center", costCenters, tx.cost_center);

        for(let tx of doc.ledger_transactions ?? [])
        {
            checkPartner(tx.override_business_partner, where);
            check("account", accounts, tx.account);
            check("asset", assets, tx.asset);
            check("cost center", costCenters, tx.override_default_cost_center);
            check("ledger transaction", transactions, tx.accrual_of);

            for(let allocation of tx.open_item_allocations ?? [])
            {
                const id = key(allocation.ledger_transaction), original = transactions.get(id);
                check("ledger transaction", transactions, allocation.ledger_transaction);
                if(allocation.type !== "cancelation" || !doc.posted)
                    continue;

                cancelations.set(id, [ ...(cancelations.get(id) ?? []), `${tx._id} of ${where}` ]);
                if(original && [ [ original.currency, tx.alternate_currency_amount ], [ original.currency2, tx.alternate_currency2_amount ] ]
                    .some(([ before, after ]) => number(before) && Math.abs(number(before) + number(after)) >= 0.005))
                    currencies.push(`${where}: ledger transaction ${tx._id} cancels ${id}`);
            }
        }
    }

    for(let [ id, by ] of cancelations)
        if(by.length > 1)
            repeated.push(`ledger transaction ${id} is canceled by ${by.join(", ")}`);

    const configsOfApps = new Map();
    for await (let doc of db.collection("documents").find({ type: "app config", owned_by: { $ne: null } }, { projection: { business: 1, owned_by: 1 } }))
        if(doc.business)
            configs.push(`document ${doc._id} belongs to business ${doc.business}, but claims to be the configuration of app ${doc.owned_by}`);
        else configsOfApps.set(key(doc.owned_by), [ ...(configsOfApps.get(key(doc.owned_by)) ?? []), doc._id ]);
    for(let [ app, ids ] of configsOfApps)
        if(ids.length > 1)
            configs.push(`app ${app} has ${ids.length} configuration databases: ${ids.join(", ")}`);

    return findings;
}

if(require.main === module)
    (async function()
    {
        const client = await new MongoClient(mongoUri()).connect();
        try
        {
            const findings = await checkData(client.db());
            for(let [ title, items ] of Object.entries(findings))
                console.log(`\n${title}: ${items.length || "none"}${items.map(item => `\n  - ${item}`).join("")}`);
            process.exitCode = Object.values(findings).some(items => items.length) ? 1 : 0;
        }
        finally { await client.close(); }
    })().catch(x =>
    {
        console.error(x?.message || x);
        process.exitCode = 2;
    });

module.exports = { checkData };
