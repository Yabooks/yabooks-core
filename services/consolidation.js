// Consolidated balances are the sum of the default ledgers of a parent business and its subsidiaries plus the entries of an
// alternate ledger (the consolidation ledger, e.g. "Group") of all of them. Which businesses take part, and how, is described
// by consolidations (see models/consolidation.js); subsidiaries may be parents themselves within the same consolidation ledger.
const mongoose = require("mongoose");
const { Business } = require("../models/business.js"), { Consolidation } = require("../models/consolidation.js");
const { Document, toCalendarDay } = require("../models/document.js"), { LedgerAccount } = require("../models/account.js");
const { toDay, locksOf, lockedUntilOf } = require("./period-lock.js");

const earlier = (a, b) => !a ? b : !b ? a : a < b ? a : b;
const later = (a, b) => !a ? b : !b ? a : a > b ? a : b;
const dayBefore = (day) => new Date(new Date(`${day}T00:00:00Z`).getTime() - 86400000).toISOString().slice(0, 10);
const LOCK_FIELDS = "name locked_until alternate_ledger_locks";

/**
 * resolves the subsidiaries of a parent business in a consolidation ledger as of a day ("YYYY-MM-DD"), including indirect ones
 *
 * The latest consolidation that started until then counts for all postings of a subsidiary. If it ended meanwhile, postings
 * until its end are included, as the disposal is recorded in the consolidation ledger, starting from these balances.
 * Consecutive periods (e.g. after a change of the share) are treated as one regarding the start of the consolidation.
 *
 * @returns {Promise<{ business: string, parent: string, method: string, share: number, factor: number, start: string,
 *     end: string, ended: boolean, included: boolean }[]>} start and end are days; included is false for the equity method
 */
async function resolveSubsidiaries(parent, alternate_ledger, until)
{
    const entries = (await Consolidation.find({ alternate_ledger, valid_from: { $lte: toCalendarDay(until) } }).sort({ valid_from: 1, _id: 1 }).lean())
        .map(entry => ({ ...entry, parent: String(entry.parent), subsidiary: String(entry.subsidiary),
            share: parseFloat(entry.share), valid_from: toDay(entry.valid_from), valid_to: toDay(entry.valid_to) }));

    const members = [], seen = new Set([ String(parent) ]);

    const visit = (parentId, within) =>
    {
        const own = entries.filter(entry => entry.parent === parentId && entry.valid_from <= within.end);

        for(let subsidiary of new Set(own.map(entry => entry.subsidiary)))
        {
            const periods = own.filter(entry => entry.subsidiary === subsidiary);
            const summed = periods.filter(entry => entry.method !== "equity"), latest = summed.at(-1) ?? periods.at(-1);

            let start = latest.valid_from;
            for(let entry of summed.toReversed())
                if(entry.valid_to && entry.valid_to === dayBefore(start))
                    start = entry.valid_from;

            // the same balances must not be added twice
            if(seen.has(subsidiary))
                throw Object.assign(new Error(`a business is consolidated more than once in ledger ${alternate_ledger} (${subsidiary})`),
                    { statusCode: 409, info: { code: "included-twice", alternate_ledger } });
            seen.add(subsidiary);

            const member = {
                business: subsidiary, parent: parentId, method: latest.method, share: latest.share,
                factor: within.factor * (latest.method === "proportional" ? latest.share / 100 : 1),
                start: later(start, within.start), end: earlier(latest.valid_to, within.end),
                ended: !!latest.valid_to && latest.valid_to < within.end, included: latest.method !== "equity"
            };
            members.push(member);

            if(member.included)
                visit(subsidiary, member);
        }
    };

    visit(String(parent), { start: null, end: until, factor: 1 });
    return members;
}

/** counts unposted documents holding ledger transactions of a business that would be missing from its balances */
async function countUnpostedDocuments(business, alternate_ledger, until, after = null)
{
    return await Document.countDocuments({ business, posted: false, ledger_transactions: { $elemMatch: {
        alternate_ledger: { $in: [ null, alternate_ledger ] },
        amount: { $ne: 0 },
        posting_date: { $lte: toCalendarDay(until), ...(after ? { $gt: toCalendarDay(after) } : {}) }
    } } });
}

/** registers a consolidation ledger with a business and detaches its lock from the one of the default ledger, keeping the current date */
async function ensureConsolidationLedger(business, alternate_ledger)
{
    const { locked_until = null } = await Business.findOne({ _id: business }, "locked_until").lean();
    await Business.updateOne({ _id: business, "alternate_ledger_locks.ledger": { $ne: alternate_ledger } },
        { $push: { alternate_ledger_locks: { ledger: alternate_ledger, locked_until } } });
    await Business.updateOne({ _id: business, alternate_ledgers: { $ne: alternate_ledger } }, { $push: { alternate_ledgers: alternate_ledger } });
}

/** sets the lock of an alternate ledger to a day ("YYYY-MM-DD"), or opens the ledger if null */
async function setLedgerLock(business, alternate_ledger, day)
{
    const locked_until = day ? toCalendarDay(day) : null;
    const { matchedCount } = await Business.updateOne({ _id: business, "alternate_ledger_locks.ledger": alternate_ledger },
        { $set: { "alternate_ledger_locks.$.locked_until": locked_until } });

    if(!matchedCount)
        await Business.updateOne({ _id: business, "alternate_ledger_locks.ledger": { $ne: alternate_ledger } },
            { $push: { alternate_ledger_locks: { ledger: alternate_ledger, locked_until } } });
}

/**
 * determines which locks have to be raised when locking the consolidation ledger of a parent business: the default ledger
 * and the consolidation ledger of the parent and of all subsidiaries included in the consolidated balances; subsidiaries that
 * left the group are locked until they left. Later locks stay as they are. Subsidiaries come first and the parent last, so
 * that a parent is never locked before its subsidiaries if raising the locks is interrupted.
 * @returns {Promise<{ business: string, name: string, until: string, default_ledger: boolean, alternate_ledger: boolean,
 *     previously: string|null }[]>} previously is the earlier one of both locks before
 */
async function planLocks(parent, alternate_ledger, until)
{
    const targets = [
        ...(await resolveSubsidiaries(parent, alternate_ledger, until)).filter(member => member.included).reverse(),
        { business: String(parent), end: until }
    ];

    const businesses = new Map((await Business.find({ _id: { $in: targets.map(target => target.business) } }, LOCK_FIELDS).lean())
        .map(business => [ String(business._id), business ]));

    const plan = [];
    for(let { business: id, end } of targets)
    {
        const business = businesses.get(id), locks = locksOf(business);
        const ownLock = lockedUntilOf(locks), ledgerLock = lockedUntilOf(locks, alternate_ledger);

        const step = {
            business: id, name: business?.name, until: end,
            default_ledger: !ownLock || ownLock < end,
            alternate_ledger: !ledgerLock || ledgerLock < end,
            previously: ownLock && ledgerLock ? earlier(ownLock, ledgerLock) : null
        };

        if(business && (step.default_ledger || step.alternate_ledger))
            plan.push(step);
    }
    return plan;
}

/** raises the locks as planned by planLocks(); may be repeated if interrupted */
async function applyLocks(plan, alternate_ledger)
{
    for(let step of plan)
    {
        const day = toCalendarDay(step.until);
        if(step.default_ledger) // unless a later date was set meanwhile
            await Business.updateOne({ _id: step.business, $or: [ { locked_until: null }, { locked_until: { $lt: day } } ] }, { $set: { locked_until: day } });
        if(step.alternate_ledger)
            await setLedgerLock(step.business, alternate_ledger, step.until);
    }
}

/**
 * finds locked consolidation ledgers whose figures could change if a ledger of a business was only locked until the given day
 * @param {string|null} until new lock ("YYYY-MM-DD"), or null if unlocked
 * @param {string} [alternate_ledger] the ledger being unlocked; the default ledger, which is part of all of them, if omitted
 * @returns {Promise<{ parent: Object, alternate_ledger: string, locked_until: string }[]>}
 */
async function findAffectedConsolidations(business, until, alternate_ledger = null)
{
    const all = await Consolidation.find(alternate_ledger ? { alternate_ledger } : {}, "parent subsidiary alternate_ledger").lean();
    const affected = [];

    for(let ledger of new Set(all.map(entry => entry.alternate_ledger)))
    {
        const entries = all.filter(entry => entry.alternate_ledger === ledger);

        // the business itself and everything above it
        const ancestors = new Set([ String(business) ]);
        for(let id of ancestors) // also visits the businesses added while iterating
            for(let entry of entries)
                if(String(entry.subsidiary) === id)
                    ancestors.add(String(entry.parent));

        for(let id of ancestors)
        {
            const itself = id === String(business);
            if(!entries.some(entry => String(entry.parent) === id) || itself && alternate_ledger)
                continue; // not a parent, or its own consolidation ledger is unlocked on purpose

            const parent = await Business.findOne({ _id: id }, LOCK_FIELDS).lean();
            const locked_until = lockedUntilOf(locksOf(parent), ledger);
            if(!locked_until)
                continue;

            const member = itself ? { included: true, end: locked_until } :
                (await resolveSubsidiaries(id, ledger, locked_until)).find(member => member.business === String(business));
            if(member?.included && (!until || until < member.end))
                affected.push({ parent, alternate_ledger: ledger, locked_until });
        }
    }

    return affected;
}

// warnings (see services/confirmation.js) if unlocking a ledger of a business until the given day affects locked consolidation ledgers; the parent is only
// named if the request may read it
async function unlockWarnings(req, business, until, alternate_ledger)
{
    const warnings = [];
    for(let affected of await findAffectedConsolidations(business, until, alternate_ledger))
    {
        const readable = await req.permissions.isAllowed(req, "read", "business", affected.parent._id);
        warnings.push({
            code: "consolidation-locked",
            message: `the consolidated balances${readable ? ` of ${affected.parent.name}` : ""} (ledger ${affected.alternate_ledger}) are locked until ${affected.locked_until} and might change`,
            parent: readable ? { _id: affected.parent._id, name: affected.parent.name } : null,
            alternate_ledger: affected.alternate_ledger,
            locked_until: affected.locked_until
        });
    }
    return warnings;
}

/** whether an account holds posted ledger transactions within a period its ledger is locked for */
async function isUsedInLockedPeriod(account)
{
    const locks = locksOf(await Business.findOne({ _id: account.business }, "locked_until alternate_ledger_locks").lean());
    const withinLock = (ledgerFilter, day) => ({ ledger_transactions: { $elemMatch: {
        account: account._id, alternate_ledger: ledgerFilter, posting_date: { $lte: toCalendarDay(day) }
    } } });

    const conditions = [ ...locks.ledgers ].filter(([ , day ]) => day).map(([ ledger, day ]) => withinLock(ledger, day));
    if(locks.default)
        conditions.push(withinLock({ $nin: [ ...locks.ledgers.keys() ] }, locks.default));

    return conditions.length > 0 && !!await Document.exists({ business: account.business, posted: true, $or: conditions });
}

/**
 * aggregation pipeline on documents summing up the accounts of several businesses by account number and type
 *
 * Everything is summed within the database in a single pass: first per account, then per number, type and business, and
 * finally per number and type. Revenues and expenses of a subsidiary before it joined the group are not part of the result
 * of the period, but of balance_before, like those of previous years.
 *
 * @param {{ business: string, factor: number, start: string|null, end: string }[]} members the parent first
 * @param {string|null} from first day of the period; without it, balances are not split into balance and balance_before
 */
function consolidatedBalancesPipeline(members, alternate_ledger, from)
{
    const id = (value) => new mongoose.Types.ObjectId(value);
    const decimal = (value) => mongoose.Types.Decimal128.fromString(String(Number(value.toPrecision(15))));
    const perBusiness = (valueOf) => ({ $switch: { branches: members.map(member =>
        ({ case: { $eq: [ "$business", id(member.business) ] }, then: valueOf(member) })), default: null } });

    const amounts = [ "balance", "adjustments", ...(from ? [ "balance_before", "adjustments_before" ] : []) ];
    const sums = Object.fromEntries(amounts.map(field => [ field, { $sum: `$${field}` } ]));

    // amount if it belongs to the consolidation ledger or the default ledger, and to the period or the time before
    const amountIf = (adjustment, before) => ({ $sum: { $cond: [ { $and: [
        { $eq: [ { $ifNull: [ "$ledger_transactions.alternate_ledger", null ] }, adjustment ? { $literal: alternate_ledger } : null ] },
        ...(from ? [ { [before ? "$lt" : "$gte"]: [ "$ledger_transactions.posting_date", "$first_day" ] } ] : [])
    ] }, "$ledger_transactions.amount", 0 ] } });

    return [
        { $match: { business: { $in: members.map(member => id(member.business)) }, posted: true } },
        { $project: { business: 1, "ledger_transactions.account": 1, "ledger_transactions.alternate_ledger": 1,
            "ledger_transactions.posting_date": 1, "ledger_transactions.amount": 1 } },
        { $unwind: "$ledger_transactions" },
        { $match: {
            "ledger_transactions.alternate_ledger": { $in: [ null, alternate_ledger ] },
            $or: members.map(member => ({ business: id(member.business), "ledger_transactions.posting_date": { $lte: toCalendarDay(member.end) } }))
        } },
        ...(from ? [ { $set: { first_day: perBusiness(member => toCalendarDay(later(from, member.start))) } } ] : []),

        // per account
        { $group: { _id: "$ledger_transactions.account", business: { $first: "$business" },
            balance: amountIf(false, false), adjustments: amountIf(true, false),
            ...(from ? { balance_before: amountIf(false, true), adjustments_before: amountIf(true, true) } : {}) } },
        { $set: { factor: perBusiness(member => decimal(member.factor)) } },
        { $set: Object.fromEntries(amounts.map(field => [ field, { $multiply: [ `$${field}`, "$factor" ] } ])) },
        { $lookup: { from: LedgerAccount.collection.collectionName, localField: "_id", foreignField: "_id", as: "account" } },
        { $unwind: "$account" },

        // per account number, type and business
        { $sort: { "account.display_number": 1, _id: 1 } },
        { $group: {
            _id: {
                display_number: { $cond: [ { $in: [ { $ifNull: [ "$account.group_display_number", "" ] }, [ "" ] ] }, "$account.display_number", "$account.group_display_number" ] },
                type: "$account.type",
                business: "$business"
            },
            display_name: { $first: "$account.display_name" },
            accounts: { $push: { _id: "$account._id", display_number: "$account.display_number", display_name: "$account.display_name" } },
            ...sums
        } },

        // per account number and type, named as in the first of the businesses using it
        { $set: { order: { $indexOfArray: [ members.map(member => id(member.business)), "$_id.business" ] } } },
        { $sort: { order: 1 } },
        { $group: {
            _id: { display_number: "$_id.display_number", type: "$_id.type" },
            display_name: { $first: "$display_name" },
            ...sums,
            businesses: { $push: { business: "$_id.business", accounts: "$accounts", ...Object.fromEntries(amounts.map(field => [ field, `$${field}` ])) } }
        } },

        // so far, balances only hold the default ledgers; the consolidated balance includes the consolidation ledger
        { $project: {
            _id: 0, display_number: "$_id.display_number", type: "$_id.type", display_name: 1, businesses: 1,
            total: "$balance", adjustments: 1, balance: { $add: [ "$balance", "$adjustments" ] },
            ...(from ? { total_before: "$balance_before", adjustments_before: 1, balance_before: { $add: [ "$balance_before", "$adjustments_before" ] } } : {})
        } },
        { $sort: { display_number: 1, type: 1 } }
    ];
}

module.exports = { resolveSubsidiaries, countUnpostedDocuments, ensureConsolidationLedger, setLedgerLock, planLocks, applyLocks,
    findAffectedConsolidations, unlockWarnings, isUsedInLockedPeriod, consolidatedBalancesPipeline };
