const { toDay } = require("./period-lock.js");

// makes sure that documents only refer to accounts, assets, cost centers and ledger transactions of their own business, as
// postings could otherwise alter the figures of a business the user has no access to

const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400 });

// ids a document refers to, by kind
const referencesOf = (state) =>
{
    const refs = { account: new Set(), asset: new Set(), "cost center": new Set(), "ledger transaction": new Set() };
    const add = (kind, id) => { if(id) refs[kind].add(String(id._id ?? id)); };

    for(let tx of state?.ledger_transactions ?? [])
    {
        add("account", tx.account);
        add("asset", tx.asset);
        add("cost center", tx.override_default_cost_center);
        add("ledger transaction", tx.accrual_of);
        for(let allocation of tx.open_item_allocations ?? [])
            add("ledger transaction", allocation.ledger_transaction);
    }
    for(let tx of state?.cost_transactions ?? [])
        add("cost center", tx.cost_center);

    return refs;
};

// those of the given ids that belong to the business
const idsOfBusiness = async (kind, business, ids) =>
{
    if(kind === "ledger transaction")
    {
        const { Document } = require("../models/document.js");
        const docs = await Document.find({ business, "ledger_transactions._id": { $in: ids } }, "ledger_transactions._id").lean();
        return docs.flatMap(doc => doc.ledger_transactions.map(tx => String(tx._id)));
    }

    const model = {
        "account": () => require("../models/account.js").LedgerAccount,
        "asset": () => require("../models/asset.js").Asset,
        "cost center": () => require("../models/costcenter.js").CostCenter
    }[kind]();
    return (await model.find({ _id: { $in: ids }, business }, "_id").lean()).map(({ _id }) => String(_id));
};

/**
 * throws an error with status 400 if a document would refer to records of another business (or missing ones); references a
 * document already had are only checked again if it is posted or moved to another business, so that it can still be changed
 * @param {Object} before state of the document before the change, null for a new one
 * @param {Object} after state after the change
 */
const assertReferences = async (before, after) =>
{
    if(!after?.business)
        return;

    const checkAll = !before || String(before.business) !== String(after.business) || (after.posted && !before.posted);
    const known = checkAll ? null : referencesOf(before);
    const own = new Set((after.ledger_transactions ?? []).map(tx => String(tx._id)));

    for(let [ kind, ids ] of Object.entries(referencesOf(after)))
    {
        ids = [ ...ids ].filter(id => !known?.[kind].has(id) && !(kind === "ledger transaction" && own.has(id)));
        if(!ids.length)
            continue;

        const found = new Set(await idsOfBusiness(kind, after.business, ids)), missing = ids.find(id => !found.has(id));
        if(missing)
            throw badRequest(`${kind} ${missing} does not belong to the business of the document`);
    }
};

/** throws an error with status 400 if a posted document does not balance per posting date and ledger, or lacks accounts */
const assertBalanced = (state) =>
{
    const totals = new Map();
    for(let tx of state.ledger_transactions ?? [])
    {
        if(!tx.account)
            throw badRequest("validation failed: every ledger transaction of a posted document needs an account");

        const context = `${toDay(tx.posting_date)}|${tx.alternate_ledger ?? ""}`;
        totals.set(context, (totals.get(context) ?? 0) + parseFloat(tx.amount?.toString() ?? "0"));
    }

    for(let total of totals.values())
        if(Math.round(total * 100) !== 0)
            throw badRequest("validation failed: debit credit difference");
};

module.exports = { assertReferences, assertBalanced };
