const mongoose = require("mongoose");
const { LedgerAccount } = require("../models/account.js"), { CostCenter, Article, Store } = require("../models/costcenter.js");
const { Document, calendarDayParameter } = require("../models/document.js"), { Asset } = require("../models/asset.js");
const { locksOf, lockedUntilOf } = require("../services/period-lock.js");
const { Business } = require("../models/business.js"), { Identity } = require("../models/identity.js"), { App } = require("../models/app.js");

/**
 * @openapi
 * components:
 *   schemas:
 *     GeneralLedgerEntry:
 *       description: >-
 *         A ledger transaction merged with the fields of its document (document_id, document_date, document_type,
 *         document_internal_reference, document_external_reference, business_partner), with populated account,
 *         business partner and asset. The general ledger endpoints of a business additionally provide open_item_relations,
 *         open_amount, accrued_by and offset_accounts; the ledger endpoints of an asset do not.
 *       allOf:
 *         - $ref: '#/components/schemas/LedgerTransaction'
 *         - type: object
 *           properties:
 *             document_id: { type: string }
 *             document_date: { type: string, format: date-time }
 *             document_type: { type: string }
 *             document_internal_reference: { type: string }
 *             document_external_reference: { type: string }
 *             account:
 *               $ref: '#/components/schemas/LedgerAccount'
 *             business_partner:
 *               $ref: '#/components/schemas/Identity'
 *             asset:
 *               $ref: '#/components/schemas/Asset'
 *             open_item_relations:
 *               type: array
 *               items:
 *                 type: object
 *                 properties:
 *                   ledger_transaction: { type: string }
 *                   type: { type: string, enum: [ cancelation, transfer, discount, payment ] }
 *                   amount: { type: number }
 *                   allocated_by_this:
 *                     type: boolean
 *                     description: >-
 *                       true if this entry settles the other one, false if it is settled by the other one
 *                   posting_date: { type: string, format: date-time, description: posting date of the other ledger transaction }
 *             open_amount:
 *               type: number
 *               nullable: true
 *               description: >-
 *                 remaining open amount; null if the account does not track open items
 *             accrued_by:
 *               type: array
 *               description: >-
 *                 IDs of the ledger transactions that are accruals of this entry
 *               items: { type: string }
 *             offset_accounts:
 *               type: array
 *               description: >-
 *                 accounts of the same document's ledger transactions with the same posting date and the opposite amount sign, largest summed amount first
 *               items:
 *                 type: object
 *                 properties:
 *                   _id: { type: string }
 *                   display_number: { type: string }
 *                   display_name: { type: string }
 *                   amount: { type: number, description: summed absolute amount }
 *     LedgerAccountBalance:
 *       description: >-
 *         A ledger account with its balance, i.e. the sum of the amounts posted on it
 *       allOf:
 *         - $ref: '#/components/schemas/LedgerAccount'
 *         - type: object
 *           properties:
 *             balance:
 *               type: number
 *               description: >-
 *                 sum of the amounts posted (from the from date, if given)
 *             balance_before:
 *               type: number
 *               description: >-
 *                 sum of the amounts posted before the from date (only if from is given)
 *     OpenItem:
 *       description: >-
 *         A ledger transaction on an account tracking open items, merged with the fields of its document
 *       allOf:
 *         - $ref: '#/components/schemas/LedgerTransaction'
 *         - type: object
 *           properties:
 *             document_id: { type: string }
 *             document_type: { type: string }
 *             document_internal_reference: { type: string }
 *             document_external_reference: { type: string }
 *             document_accounts:
 *               type: array
 *               description: >-
 *                 accounts of all ledger transactions of the document
 *               items: { type: string }
 *             account:
 *               $ref: '#/components/schemas/LedgerAccount'
 *             business_partner:
 *               $ref: '#/components/schemas/Identity'
 *             open_items_allocated:
 *               type: array
 *               description: >-
 *                 open item allocations other ledger transactions hold against this one, with their document's fields
 *               items:
 *                 type: object
 *                 properties:
 *                   _id: { type: string, description: ID of this (the referenced) ledger transaction }
 *                   type: { type: string, enum: [ cancelation, transfer, discount, payment ] }
 *                   amount: { type: number }
 *                   document_id: { type: string }
 *                   document_type: { type: string }
 *                   document_internal_reference: { type: string }
 *                   document_external_reference: { type: string }
 *                   business_partner:
 *                     $ref: '#/components/schemas/Identity'
 *             open_amount:
 *               type: number
 *               description: >-
 *                 remaining open amount
 */

// enriches ledger transactions with their open item relations and, on accounts that track open items, with the remaining open amount;
// by convention, the ledger transaction holding an open item allocation is the payment, discount, transfer or cancelation of the
// ledger transaction the allocation references; both directions are looked up per ledger transaction along indexes (the ids of
// ledger transactions, and the ledger transactions allocations reference), so that the effort grows with the number of ledger
// transactions, not with its square (as when matching every ledger transaction against all allocations of the business)
const openItemStatusStages = (business, alternateLedgerFilter) => (
[
    // posting dates of the ledger transactions this one settles, i.e. its own allocations reference; without allocations, an id
    // that does not exist is looked up, as an empty list would look up all documents without ledger transactions (null)
    { $set: { allocation_target_ids: { $cond: [
        { $gt: [ { $size: { $ifNull: [ "$open_item_allocations", [] ] } }, 0 ] },
        "$open_item_allocations.ledger_transaction",
        [ new mongoose.Types.ObjectId("000000000000000000000000") ]
    ] } } },
    { $lookup: { from: Document.collection.collectionName, as: "allocation_targets",
        localField: "allocation_target_ids", foreignField: "ledger_transactions._id",
        let: { targets: { $ifNull: [ "$open_item_allocations.ledger_transaction", [] ] } }, pipeline: [
            { $unwind: "$ledger_transactions" },
            { $match: { $expr: { $in: [ "$ledger_transactions._id", "$$targets" ] } } },
            { $replaceRoot: { newRoot: { _id: "$ledger_transactions._id", posting_date: "$ledger_transactions.posting_date", business: "$business", posted: "$posted" } } },
            { $match: { business, posted: true } } // after reshaping, so that it does not lure the query planner away from the index on the ids
        ] } },

    // allocations of other ledger transactions settling this one
    { $lookup: { from: Document.collection.collectionName, as: "allocations_of_others",
        localField: "_id", foreignField: "ledger_transactions.open_item_allocations.ledger_transaction",
        let: { target: "$_id" }, pipeline: [
            { $unwind: "$ledger_transactions" },
            { $match: alternateLedgerFilter },
            { $unwind: "$ledger_transactions.open_item_allocations" },
            { $match: { $expr: { $eq: [ "$ledger_transactions.open_item_allocations.ledger_transaction", "$$target" ] } } },
            { $replaceRoot: { newRoot: {
                holder: "$ledger_transactions._id",
                holder_posting_date: "$ledger_transactions.posting_date",
                type: "$ledger_transactions.open_item_allocations.type",
                amount: "$ledger_transactions.open_item_allocations.amount",
                business: "$business",
                posted: "$posted"
            } } },
            { $match: { business, posted: true } }, // after reshaping, see above
            { $unset: [ "business", "posted" ] }
        ] } },

    // relations to other ledger transactions, seen from this ledger transaction: allocated_by_this means this ledger transaction
    // settles the other one (e.g. is its payment), otherwise the other ledger transaction settles this one (e.g. it was paid)
    { $set: { open_item_relations: { $concatArrays: [
        { $map: { input: { $ifNull: [ "$open_item_allocations", [] ] }, as: "allocation", in: {
            ledger_transaction: "$$allocation.ledger_transaction", type: "$$allocation.type", amount: "$$allocation.amount",
            allocated_by_this: true, posting_date: { $first: { $map: {
                input: { $filter: { input: "$allocation_targets", cond: { $eq: [ "$$this._id", "$$allocation.ledger_transaction" ] } } },
                in: "$$this.posting_date"
            } } }
        } } },
        { $map: { input: "$allocations_of_others", in: {
            ledger_transaction: "$$this.holder", type: "$$this.type", amount: "$$this.amount",
            allocated_by_this: false, posting_date: "$$this.holder_posting_date"
        } } }
    ] } } },
    { $unset: [ "allocation_target_ids", "allocation_targets", "allocations_of_others" ] },

    // own allocations reduce the open amount, allocations of others against this ledger transaction add to it
    { $set: { open_amount: { $cond: [ "$account.track_open_items", { $add: [
        "$amount",
        { $multiply: [ { $sum: { $map: { input: { $filter: { input: "$open_item_relations", cond: "$$this.allocated_by_this" } }, in: "$$this.amount" } } }, -1 ] },
        { $sum: { $map: { input: { $filter: { input: "$open_item_relations", cond: { $not: [ "$$this.allocated_by_this" ] } } }, in: "$$this.amount" } } }
    ] }, null ] } } }
]);

// enriches ledger transactions with accrued_by: the ledger transactions that are accruals of this one, i.e. reference it by accrual_of
// (the holder of accrual_of is the accrual, the referenced ledger transaction is the accrued one); collected for the whole business at once
const accrualStages = (business, alternateLedgerFilter) => (
[
    { $lookup: { from: Document.collection.collectionName, as: "all_accruals", pipeline: [
        { $match: { business, posted: true, ledger_transactions: { $elemMatch: { accrual_of: { $ne: null } } } } },
        { $unwind: "$ledger_transactions" },
        { $match: { $and: [ alternateLedgerFilter, { "ledger_transactions.accrual_of": { $ne: null } } ] } },
        { $replaceRoot: { newRoot: { _id: "$ledger_transactions._id", accrual_of: "$ledger_transactions.accrual_of" } } }
    ] } },
    { $set: { accrued_by: { $map: { input: { $filter: { input: "$all_accruals", cond: { $eq: [ "$$this.accrual_of", "$_id" ] } } }, in: "$$this._id" } } } },
    { $unset: "all_accruals" }
]);

// enriches ledger transactions with offset_accounts: the accounts of the same document's ledger transactions with the same posting date
// and the opposite amount sign (each posting date balances on its own, e.g. accruals dated differently), ordered by their summed absolute
// amount, largest first; requires the document's ledger transactions in document_ledger_transactions (set before unwinding), which is
// removed afterwards; inLedger decides per ledger transaction ($$this) whether it belongs to the ledger
const offsetAccountStages = (inLedger) => (
[
    { $set: { offset_ledger_transactions: { $filter: { input: "$document_ledger_transactions", cond: { $and: [
        inLedger, { $eq: [ "$$this.posting_date", "$posting_date" ] }, { $lt: [ { $multiply: [ "$$this.amount", "$amount" ] }, 0 ] }
    ] } } } } },
    { $set: { offset_accounts: { $map: { input: { $setUnion: [ "$offset_ledger_transactions.account" ] }, as: "offset_account", in: {
        account: "$$offset_account",
        amount: { $abs: { $sum: { $map: { input: { $filter: { input: "$offset_ledger_transactions", cond: { $eq: [ "$$this.account", "$$offset_account" ] } } }, in: "$$this.amount" } } } }
    } } } } },
    { $set: { offset_accounts: { $sortArray: { input: "$offset_accounts", sortBy: { amount: -1 } } } } },
    { $lookup: { from: LedgerAccount.collection.collectionName, localField: "offset_accounts.account", foreignField: "_id", as: "offset_account_details",
        pipeline: [ { $project: { display_number: 1, display_name: 1 } } ] } },
    { $set: { offset_accounts: { $map: { input: "$offset_accounts", as: "offset_account", in: { $mergeObjects: [
        { $first: { $filter: { input: "$offset_account_details", cond: { $eq: [ "$$this._id", "$$offset_account.account" ] } } } },
        { amount: "$$offset_account.amount" }
    ] } } } } },
    { $unset: [ "document_ledger_transactions", "offset_ledger_transactions", "offset_account_details" ] }
]);

// fields the enrichment of general ledger entries adds, replaces or removes (see the general ledger routes), and filters on
// added data that are the same as filters on the entries before enrichment (lookups by id)
const generalLedgerEnrichedFields = [ "account", "business_partner", "asset", "offset_accounts", "document_ledger_transactions",
    "offset_ledger_transactions", "offset_account_details", "allocation_target_ids", "allocation_targets", "allocations_of_others",
    "open_item_relations", "open_amount", "all_accruals", "accrued_by" ];
const generalLedgerFilterAliases = { "account._id": "account", "business_partner._id": "business_partner", "asset._id": "asset" };

// entries of the default ledger and an alternate ledger as pipeline and options for paginatedAggregatePipelineWithFilters();
// business is the id of a business, or a condition for several ones (e.g. { $in: [ ... ] })
const generalLedgerQuery = (business, alternate_ledger) =>
{
    const inLedger = { "ledger_transactions.alternate_ledger": { $in: [ null, alternate_ledger ] } };

    const pipeline = [
        { $match: { business, posted: true } },
        { $set: { document_ledger_transactions: "$ledger_transactions" } },
        { $unwind: "$ledger_transactions" },
        { $match: inLedger },
        { $set: { "business_partner": { $ifNull: [ "$ledger_transactions.override_business_partner", "$business_partner", null ] } } },
        { $replaceRoot: { newRoot: { $mergeObjects: [ "$$ROOT", "$ledger_transactions", {
            document_id: "$$ROOT._id",
            document_date: "$$ROOT.date",
            document_type: "$$ROOT.type",
            document_internal_reference: "$$ROOT.internal_reference",
            document_external_reference: "$$ROOT.external_reference",
            business_partner: "$$ROOT.business_partner"
        } ] } }  },
        { $unset: [ "override_business_partner", "thumbnail", "type" ] },
        { $project: { bytes: 0, ledger_transactions: 0, cost_transactions: 0, date: 0 } },
        { $match: { account: { $ne: null } } } // ledger transactions without account are dropped by the account lookup below
    ];

    const options = {
        // added per ledger transaction, so only for the requested page unless filtered or sorted by the request
        enrich: [
            ...offsetAccountStages({ $in: [ { $ifNull: [ "$$this.alternate_ledger", null ] }, [ null, { $literal: alternate_ledger } ] ] }),
            { $lookup: { from: LedgerAccount.collection.collectionName, localField: "account", foreignField: "_id", as: "account" } },
            { $unwind: "$account" },
            { $lookup: { from: Identity.collection.collectionName, localField: "business_partner", foreignField: "_id", as: "business_partner" } },
            { $unwind: { path: "$business_partner", preserveNullAndEmptyArrays: true } },
            { $lookup: { from: Asset.collection.collectionName, localField: "asset", foreignField: "_id", as: "asset" } },
            { $unwind: { path: "$asset", preserveNullAndEmptyArrays: true } },
            ...openItemStatusStages(business, inLedger),
            ...accrualStages(business, inLedger)
        ],
        enrichedFields: generalLedgerEnrichedFields,
        aliases: generalLedgerFilterAliases,
        sort: { "posting_date": 1, "_id": 1 } // _id for a definite order across pages
    };

    return { pipeline, options };
};

// helpers for creating cancelation and accrual records: calendar days as "YYYY-MM-DD", amounts in cents to avoid rounding drift
const toDay = (date) => !date ? null : date instanceof Date ? date.toISOString().slice(0, 10) : new Date(date.split("Z")[0] + "Z").toISOString().slice(0, 10);
const toCents = (amount) => Math.round(parseFloat(amount?.toString() ?? "0") * 100);
const fromCents = (cents) => mongoose.Types.Decimal128.fromString((cents / 100).toFixed(2));
const negate = (amount) => // exact, as foreign currencies may have more than two decimal places
{
    const text = amount?.toString();
    return !text || !parseFloat(text) ? amount : mongoose.Types.Decimal128.fromString(text.startsWith("-") ? text.slice(1) : `-${text}`);
};
const monthRegex = /^\d{4}-(0[1-9]|1[0-2])$/;
const lastDayOfMonth = (year, month) => new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10); // month 1-12

// the day until which a ledger of the business is locked (the default ledger if none is given) or null; posting dates must lie after it
const getLockedUntil = async (business, alternate_ledger) =>
    lockedUntilOf(locksOf(await Business.findOne({ _id: business }, "locked_until alternate_ledger_locks").lean()), alternate_ledger);

// ids of ledger transactions of a business that were canceled by another ledger transaction or are cancelations themselves
const getCancelationRelatedIds = async (business, ids) =>
{
    // only documents holding one of the ledger transactions, or allocating one of them, can relate them to a cancelation
    const docs = await Document.find({ business, "ledger_transactions.open_item_allocations.type": "cancelation", $or: [
        { "ledger_transactions._id": { $in: ids } },
        { "ledger_transactions.open_item_allocations.ledger_transaction": { $in: ids } }
    ] }, "ledger_transactions");
    const related = new Set();

    for(let doc of docs)
        for(let tx of doc.ledger_transactions)
            for(let allocation of tx.open_item_allocations ?? [])
                if(allocation.type === "cancelation")
                    related.add(tx._id.toString()).add(allocation.ledger_transaction.toString());

    return ids.map(id => id.toString()).filter(id => related.has(id));
};

// ids of ledger transactions of a business referencing one of the given ledger transactions by accrual_of, except canceled ones
const getAccruals = async (business, ids) =>
{
    const docs = await Document.find({ business, "ledger_transactions.accrual_of": { $in: ids } }, "ledger_transactions");
    const idSet = new Set(ids.map(id => id.toString()));
    const accruals = docs.flatMap(doc => doc.ledger_transactions.filter(tx => tx.accrual_of && idSet.has(tx.accrual_of.toString())).map(tx => tx._id.toString()));
    const canceled = new Set(await getCancelationRelatedIds(business, accruals));
    return accruals.filter(id => !canceled.has(id));
};

// what is left of a ledger transaction, in cents: its amount less what it settles itself, and plus what others settle of it
const getOpenCents = async (business, tx) =>
{
    const docs = await Document.find({ business, posted: true, "ledger_transactions.open_item_allocations.ledger_transaction": tx._id }, "ledger_transactions").lean();
    const allocatedByOthers = docs.flatMap(doc => doc.ledger_transactions).flatMap(other => other.open_item_allocations ?? [])
        .filter(allocation => tx._id.equals(allocation.ledger_transaction));
    const sum = (allocations) => allocations.reduce((total, { amount }) => total + toCents(amount), 0);
    return toCents(tx.amount) - sum(tx.open_item_allocations ?? []) + sum(allocatedByOthers);
};

module.exports = function(api)
{
    /**
     * @openapi
     * /api/v1/businesses/{id}/general-ledger:
     *   get:
     *     summary: Get general ledger entries of a business
     *     description: >-
     *       Each entry is enriched with open_item_relations and open_amount. open_item_relations lists the open item allocations between this and other ledger transactions ({ ledger_transaction, type, amount, allocated_by_this, posting_date of the other ledger transaction }). By convention, the ledger transaction holding an allocation is the payment, discount, transfer or cancelation of the ledger transaction it references, so allocated_by_this = true means this entry settles the other one, false means it is settled by the other one (paid, discounted, transferred or canceled). open_amount is the remaining open amount, null if the account does not track open items. accrued_by lists the ledger transactions that are accruals of this entry: the ledger transaction holding accrual_of is the accrual of the (accrued) ledger transaction referenced there. offset_accounts lists the accounts of the same document's ledger transactions with the same posting date and the opposite amount sign ({ _id, display_number, display_name, amount = summed absolute amount }), largest amount first.
     *     tags:
     *       - general-ledger
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the business
     *     responses:
     *       200:
     *         description: Successful response
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               allOf:
     *                 - $ref: '#/components/schemas/PaginatedResponse'
     *                 - properties:
     *                     data:
     *                       type: array
     *                       items:
     *                         $ref: '#/components/schemas/GeneralLedgerEntry'
     */
    api.get("/api/v1/businesses/:id/general-ledger", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "general-ledger", req.params.id, res);

            res.send(await req.paginatedAggregatePipelineWithFilters(Document,
            [
                { $match: { business: new mongoose.Types.ObjectId(req.params.id), posted: true } },
                { $set: { document_ledger_transactions: "$ledger_transactions" } },
                { $unwind: "$ledger_transactions" },
                { $match: { "ledger_transactions.alternate_ledger": null } },
                { $set: { "business_partner": { $ifNull: [ "$ledger_transactions.override_business_partner", "$business_partner", null ] } } },
                { $replaceRoot: { newRoot: { $mergeObjects: [ "$$ROOT", "$ledger_transactions", {
                    document_id: "$$ROOT._id",
                    document_date: "$$ROOT.date",
                    document_type: "$$ROOT.type",
                    document_internal_reference: "$$ROOT.internal_reference",
                    document_external_reference: "$$ROOT.external_reference",
                    business_partner: "$$ROOT.business_partner"
                } ] } } },
                { $unset: [ "override_business_partner", "thumbnail", "type" ] },
                { $project: { bytes: 0, ledger_transactions: 0, cost_transactions: 0, date: 0 } },
                { $match: { account: { $ne: null } } } // ledger transactions without account are dropped by the account lookup below
            ], {
                // added per ledger transaction, so only for the requested page unless filtered or sorted by the request
                enrich: [
                    ...offsetAccountStages({ $eq: [ { $ifNull: [ "$$this.alternate_ledger", null ] }, null ] }),
                    { $lookup: { from: LedgerAccount.collection.collectionName, localField: "account", foreignField: "_id", as: "account" } },
                    { $unwind: "$account" },
                    { $lookup: { from: Identity.collection.collectionName, localField: "business_partner", foreignField: "_id", as: "business_partner" } },
                    { $unwind: { path: "$business_partner", preserveNullAndEmptyArrays: true } },
                    { $lookup: { from: Asset.collection.collectionName, localField: "asset", foreignField: "_id", as: "asset" } },
                    { $unwind: { path: "$asset", preserveNullAndEmptyArrays: true } },
                    ...openItemStatusStages(new mongoose.Types.ObjectId(req.params.id), { "ledger_transactions.alternate_ledger": null }),
                    ...accrualStages(new mongoose.Types.ObjectId(req.params.id), { "ledger_transactions.alternate_ledger": null })
                ],
                enrichedFields: generalLedgerEnrichedFields,
                aliases: generalLedgerFilterAliases,
                sort: { "posting_date": 1, "_id": 1 } // _id for a definite order across pages
            }));
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/businesses/{id}/general-ledger/{alternate_ledger}:
     *   get:
     *     summary: Get general ledger entries of a business for an alternate ledger
     *     description: >-
     *       Each entry is enriched with open_item_relations and open_amount. open_item_relations lists the open item allocations between this and other ledger transactions ({ ledger_transaction, type, amount, allocated_by_this, posting_date of the other ledger transaction }). By convention, the ledger transaction holding an allocation is the payment, discount, transfer or cancelation of the ledger transaction it references, so allocated_by_this = true means this entry settles the other one, false means it is settled by the other one (paid, discounted, transferred or canceled). open_amount is the remaining open amount, null if the account does not track open items. accrued_by lists the ledger transactions that are accruals of this entry: the ledger transaction holding accrual_of is the accrual of the (accrued) ledger transaction referenced there. offset_accounts lists the accounts of the same document's ledger transactions with the same posting date and the opposite amount sign ({ _id, display_number, display_name, amount = summed absolute amount }), largest amount first.
     *     tags:
     *       - general-ledger
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the business
     *       - in: path
     *         name: alternate_ledger
     *         required: true
     *         schema:
     *           type: string
     *         description: Identifier of the alternate ledger
     *     responses:
     *       200:
     *         description: Successful response
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               allOf:
     *                 - $ref: '#/components/schemas/PaginatedResponse'
     *                 - properties:
     *                     data:
     *                       type: array
     *                       items:
     *                         $ref: '#/components/schemas/GeneralLedgerEntry'
     */
    api.get("/api/v1/businesses/:id/general-ledger/:alternate_ledger", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "general-ledger", req.params.id, res);

            const { pipeline, options } = generalLedgerQuery(new mongoose.Types.ObjectId(req.params.id), req.params.alternate_ledger);
            res.send(await req.paginatedAggregatePipelineWithFilters(Document, pipeline, options));
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/businesses/{id}/general-ledger-balances:
     *   get:
     *     summary: Get account balances from the general ledger of a business
     *     tags:
     *       - general-ledger
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the business
     *       - in: query
     *         name: from
     *         schema:
     *           type: string
     *           format: date
     *         description: Start date; balance before this date is returned separately as balance_before
     *       - in: query
     *         name: until
     *         schema:
     *           type: string
     *           format: date
     *         description: Only include transactions posted on or before this date
     *     responses:
     *       200:
     *         description: Successful response
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               allOf:
     *                 - $ref: '#/components/schemas/PaginatedResponse'
     *                 - properties:
     *                     data:
     *                       type: array
     *                       items:
     *                         $ref: '#/components/schemas/LedgerAccountBalance'
     */
    api.get("/api/v1/businesses/:id/general-ledger-balances", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "general-ledger", req.params.id, res);

            let date_conditions = [], fromDate = null;
            if(req.query.from) {
                fromDate = calendarDayParameter(req.query.from, "from");
                req.query.from = undefined;
            }
            if(req.query.until) {
                date_conditions.push({ "ledger_transactions.posting_date": { $lte: calendarDayParameter(req.query.until, "until") } });
                req.query.until = undefined;
            }

            let groupStage = { _id: "$ledger_transactions.account", balance: { $sum: "$ledger_transactions.amount" } };
            if(fromDate) {
                groupStage.balance = { $sum: { $cond: [ { $gte: [ "$ledger_transactions.posting_date", fromDate ] }, "$ledger_transactions.amount", 0 ] } };
                groupStage.balance_before = { $sum: { $cond: [ { $lt: [ "$ledger_transactions.posting_date", fromDate ] }, "$ledger_transactions.amount", 0 ] } };
            }

            res.send(await req.paginatedAggregatePipelineWithFilters(Document,
            [
                { $match: { business: new mongoose.Types.ObjectId(req.params.id), posted: true } },
                { $unwind: "$ledger_transactions" },
                { $match: { $and: [ { "ledger_transactions.alternate_ledger": null }, ...date_conditions ] } },
                { $group: groupStage },
                { $lookup: { from: LedgerAccount.collection.collectionName, localField: "_id", foreignField: "_id", as: "account" } },
                { $unwind: "$account" },
                { $replaceRoot: { newRoot: { $mergeObjects: [ "$$ROOT", "$account" ] } } },
                { $project: { account: 0 } },
                { $sort: { display_number: 1, _id: 1 } }
            ]));
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/businesses/{id}/general-ledger-balances/{alternate_ledger}:
     *   get:
     *     summary: Get account balances from the general ledger of a business for an alternate ledger
     *     tags:
     *       - general-ledger
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the business
     *       - in: path
     *         name: alternate_ledger
     *         required: true
     *         schema:
     *           type: string
     *         description: Identifier of the alternate ledger
     *       - in: query
     *         name: from
     *         schema:
     *           type: string
     *           format: date
     *         description: Start date; balance before this date is returned separately as balance_before
     *       - in: query
     *         name: until
     *         schema:
     *           type: string
     *           format: date
     *         description: Only include transactions posted on or before this date
     *     responses:
     *       200:
     *         description: Successful response
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               allOf:
     *                 - $ref: '#/components/schemas/PaginatedResponse'
     *                 - properties:
     *                     data:
     *                       type: array
     *                       items:
     *                         $ref: '#/components/schemas/LedgerAccountBalance'
     */
    api.get("/api/v1/businesses/:id/general-ledger-balances/:alternate_ledger", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "general-ledger", req.params.id, res);

            let date_conditions = [], fromDate = null;
            if(req.query.from) {
                fromDate = calendarDayParameter(req.query.from, "from");
                req.query.from = undefined;
            }
            if(req.query.until) {
                date_conditions.push({ "ledger_transactions.posting_date": { $lte: calendarDayParameter(req.query.until, "until") } });
                req.query.until = undefined;
            }

            let groupStage = { _id: "$ledger_transactions.account", balance: { $sum: "$ledger_transactions.amount" } };
            if(fromDate) {
                groupStage.balance = { $sum: { $cond: [ { $gte: [ "$ledger_transactions.posting_date", fromDate ] }, "$ledger_transactions.amount", 0 ] } };
                groupStage.balance_before = { $sum: { $cond: [ { $lt: [ "$ledger_transactions.posting_date", fromDate ] }, "$ledger_transactions.amount", 0 ] } };
            }

            res.send(await req.paginatedAggregatePipelineWithFilters(Document,
            [
                { $match: { business: new mongoose.Types.ObjectId(req.params.id), posted: true } },
                { $unwind: "$ledger_transactions" },
                { $match: { $and: [
                    { $or: [ { "ledger_transactions.alternate_ledger": null }, { "ledger_transactions.alternate_ledger": req.params.alternate_ledger } ] },
                    ...date_conditions ] } },
                { $group: groupStage },
                { $lookup: { from: LedgerAccount.collection.collectionName, localField: "_id", foreignField: "_id", as: "account" } },
                { $unwind: "$account" },
                { $replaceRoot: { newRoot: { $mergeObjects: [ "$$ROOT", "$account" ] } } },
                { $project: { account: 0 } },
                { $sort: { display_number: 1, _id: 1 } }
            ]));
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/businesses/{id}/open-items:
     *   get:
     *     summary: Get open items of a business
     *     description: Returns ledger transactions on accounts that track open items, enriched with their allocation status and remaining open amount. By convention, the ledger transaction holding an open item allocation (open_item_allocations) is the payment, discount, transfer or cancelation of the ledger transaction the allocation references; open_items_allocated lists the allocations other ledger transactions hold against this one. document_accounts lists the accounts of all ledger transactions of the entry's document (e.g. to recognize payments by an account tagged as bank account).
     *     tags:
     *       - general-ledger
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the business
     *     responses:
     *       200:
     *         description: Successful response
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               allOf:
     *                 - $ref: '#/components/schemas/PaginatedResponse'
     *                 - properties:
     *                     data:
     *                       type: array
     *                       items:
     *                         $ref: '#/components/schemas/OpenItem'
     */
    api.get("/api/v1/businesses/:id/open-items", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "general-ledger", req.params.id, res);

            res.send(await req.paginatedAggregatePipelineWithFilters(Document,
            [
                { $match: { business: new mongoose.Types.ObjectId(req.params.id), posted: true } },

                // accounts of all ledger transactions of the document, e.g. to tell payments (booked against a bank account) apart
                { $set: { document_accounts: "$ledger_transactions.account" } },
                { $unwind: "$ledger_transactions" },
                { $match: { "ledger_transactions.alternate_ledger": null } },
                { $set: { "business_partner": { $ifNull: [ "$ledger_transactions.override_business_partner", "$business_partner", null ] } } },
                { $replaceRoot: { newRoot: { $mergeObjects: [ "$$ROOT", "$ledger_transactions", {
                    document_id: "$$ROOT._id",
                    document_type: "$$ROOT.type",
                    document_internal_reference: "$$ROOT.internal_reference",
                    document_external_reference: "$$ROOT.external_reference",
                    business_partner: "$$ROOT.business_partner"
                } ] } } },
                { $unset: [ "override_business_partner", "thumbnail", "type" ] },
                { $project: { bytes: 0, ledger_transactions: 0, cost_transactions: 0 } },
                { $lookup: { from: LedgerAccount.collection.collectionName, localField: "account", foreignField: "_id", as: "account" } },
                { $unwind: "$account" },
                { $lookup: { from: Identity.collection.collectionName, localField: "business_partner", foreignField: "_id", as: "business_partner" } },
                { $unwind: { path: "$business_partner", preserveNullAndEmptyArrays: true } },

                // filter for ledger transactions of accounts only that track open items
                { $match: { "account.track_open_items": true } },

                // look up ledger transactions that settle this one, i.e. hold an open item allocation referencing it
                { $lookup: { from: Document.collection.collectionName, let: { localId: "$_id" }, as: "open_items_allocated",
                    localField: "_id", foreignField: "ledger_transactions.open_item_allocations.ledger_transaction", // only documents allocating this one, via index
                    pipeline: [
                    { $match: { business: new mongoose.Types.ObjectId(req.params.id), posted: true } },
                    { $unwind: "$ledger_transactions" },
                    { $match: { "ledger_transactions.alternate_ledger": null } },
                    { $set: { "business_partner": { $ifNull: [ "$ledger_transactions.override_business_partner", "$business_partner", null ] } } },
                    { $unwind: "$ledger_transactions.open_item_allocations" },
                    { $replaceRoot: { newRoot: { $mergeObjects: [ "$ledger_transactions.open_item_allocations", {
                        document_id: "$$ROOT._id",
                        document_type: "$$ROOT.type",
                        document_internal_reference: "$$ROOT.internal_reference",
                        document_external_reference: "$$ROOT.external_reference",
                        business_partner: "$$ROOT.business_partner",
                        _id: "$ledger_transactions.open_item_allocations.ledger_transaction"
                    } ] } } },
                    { $unset: [ "override_business_partner", "thumbnail", "ledger_transaction" ] },
                    { $lookup: { from: Identity.collection.collectionName, localField: "business_partner", foreignField: "_id", as: "business_partner" } },
                    { $unwind: { path: "$business_partner", preserveNullAndEmptyArrays: true } },
                    { $match: { $expr: { $eq: [ "$_id", "$$localId" ] } } }
                ] } },

                // merge links of both directions, and sum up open amount
                { $set: { open_amount: { $add: [
                    "$amount",
                    { $multiply: [ { $sum: "$open_item_allocations.amount" }, -1 ] },
                    { $sum: "$open_items_allocated.amount" }
                ] } } },

                // drop fully cleared items (net open amount ~0) — this is a list of *open* items
                { $match: { $expr: { $gte: [ { $abs: "$open_amount" }, 0.01 ] } } },

                // sort by account display number, due date, and posting date
                { $sort: { "account.display_number": 1, "due_date": 1, "posting_date": 1, "_id": 1 } }
            ]));
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/businesses/{id}/open-items/groups:
     *   get:
     *     summary: Get open items of a business grouped by account and business partner
     *     description: Aggregates the same open items as /open-items into per-account totals, broken down by business partner, for building an account → business partner tree.
     *     tags:
     *       - general-ledger
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the business
     *     responses:
     *       200:
     *         description: Successful response
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               allOf:
     *                 - $ref: '#/components/schemas/PaginatedResponse'
     *                 - properties:
     *                     data:
     *                       type: array
     *                       items:
     *                         type: object
     *                         properties:
     *                           account:
     *                             type: string
     *                           display_number:
     *                             type: string
     *                           display_name:
     *                             type: string
     *                           open_amount:
     *                             type: number
     *                             description: Net sum of open amounts. Can be zero even with open items present if they happen to offset — use credit_amount/debit_amount to tell that apart from "no open items".
     *                           credit_amount:
     *                             type: number
     *                             description: Sum of positive (credit) open amounts only.
     *                           debit_amount:
     *                             type: number
     *                             description: Sum of negative (debit) open amounts only.
     *                           item_count:
     *                             type: integer
     *                           business_partners:
     *                             type: array
     *                             items:
     *                               type: object
     *                               properties:
     *                                 _id:
     *                                   type: string
     *                                   nullable: true
     *                                 name:
     *                                   type: string
     *                                   nullable: true
     *                                 open_amount:
     *                                   type: number
     *                                 credit_amount:
     *                                   type: number
     *                                 debit_amount:
     *                                   type: number
     *                                 item_count:
     *                                   type: integer
     */
    api.get("/api/v1/businesses/:id/open-items/groups", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "general-ledger", req.params.id, res);

            res.send(await req.paginatedAggregatePipelineWithFilters(Document,
            [
                { $match: { business: new mongoose.Types.ObjectId(req.params.id), posted: true } },
                { $unwind: "$ledger_transactions" },
                { $match: { "ledger_transactions.alternate_ledger": null } },
                { $set: { "business_partner": { $ifNull: [ "$ledger_transactions.override_business_partner", "$business_partner", null ] } } },
                { $replaceRoot: { newRoot: { $mergeObjects: [ "$$ROOT", "$ledger_transactions" ] } } },
                { $project: { bytes: 0, thumbnail: 0, ledger_transactions: 0, cost_transactions: 0 } },
                { $lookup: { from: LedgerAccount.collection.collectionName, localField: "account", foreignField: "_id", as: "account" } },
                { $unwind: "$account" },
                { $lookup: { from: Identity.collection.collectionName, localField: "business_partner", foreignField: "_id", as: "business_partner" } },
                { $unwind: { path: "$business_partner", preserveNullAndEmptyArrays: true } },

                // filter for ledger transactions of accounts only that track open items
                { $match: { "account.track_open_items": true } },

                // look up open item allocations held by ledger transactions that settle this one
                { $lookup: { from: Document.collection.collectionName, let: { localId: "$_id" }, as: "open_items_allocated",
                    localField: "_id", foreignField: "ledger_transactions.open_item_allocations.ledger_transaction", // only documents allocating this one, via index
                    pipeline: [
                    { $match: { business: new mongoose.Types.ObjectId(req.params.id), posted: true } },
                    { $unwind: "$ledger_transactions" },
                    { $match: { "ledger_transactions.alternate_ledger": null } },
                    { $unwind: "$ledger_transactions.open_item_allocations" },
                    { $match: { $expr: { $eq: [ "$ledger_transactions.open_item_allocations.ledger_transaction", "$$localId" ] } } },
                    { $replaceRoot: { newRoot: "$ledger_transactions.open_item_allocations" } }
                ] } },

                // merge links of both directions, and sum up open amount
                { $set: { open_amount: { $add: [
                    "$amount",
                    { $multiply: [ { $sum: "$open_item_allocations.amount" }, -1 ] },
                    { $sum: "$open_items_allocated.amount" }
                ] } } },

                // drop fully cleared items (net open amount ~0) — a cleared item shouldn't count
                // towards a group's item_count or amounts at all
                { $match: { $expr: { $gte: [ { $abs: "$open_amount" }, 0.01 ] } } },

                // group by account + business partner. Credit/debit are kept apart (not just netted
                // into open_amount) so a group holding e.g. one +100 and one -100 open item — two
                // distinct open items that happen to offset, not a cleared pair — doesn't summarize
                // as "€ 0,00" and look fully cleared.
                { $group: {
                    _id: { account: "$account._id", business_partner: "$business_partner._id" },
                    account_display_number: { $first: "$account.display_number" },
                    account_display_name: { $first: "$account.display_name" },
                    business_partner_name: { $first: "$business_partner.full_name" },
                    open_amount:   { $sum: "$open_amount" },
                    credit_amount: { $sum: { $cond: [ { $gt: [ "$open_amount", 0 ] }, "$open_amount", 0 ] } },
                    debit_amount:  { $sum: { $cond: [ { $lt: [ "$open_amount", 0 ] }, "$open_amount", 0 ] } },
                    item_count:    { $sum: 1 }
                } },

                // group by account, collecting the business partner breakdown
                { $group: {
                    _id: "$_id.account",
                    display_number: { $first: "$account_display_number" },
                    display_name: { $first: "$account_display_name" },
                    open_amount:   { $sum: "$open_amount" },
                    credit_amount: { $sum: "$credit_amount" },
                    debit_amount:  { $sum: "$debit_amount" },
                    item_count:    { $sum: "$item_count" },
                    business_partners: { $push: {
                        _id: "$_id.business_partner",
                        name: "$business_partner_name",
                        open_amount: "$open_amount",
                        credit_amount: "$credit_amount",
                        debit_amount: "$debit_amount",
                        item_count: "$item_count"
                    } }
                } },

                { $set: { account: "$_id" } },
                { $unset: "_id" },
                { $sort: { display_number: 1, account: 1 } }
            ], { uniqueFields: [ "account" ] }));
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/documents/{id}/ledger-transactions/{ledger_transaction}/cancel:
     *   post:
     *     summary: Cancel a posting by adding reversing ledger transactions to the document
     *     description: Reverses all ledger transactions of the document that share the posting day and ledger of the given ledger transaction (so that debit and credit stay balanced). Each reversing ledger transaction holds an open item allocation of type cancelation referencing the ledger transaction it reverses. Fails if the posting date is not after the date the ledger is locked until (alternate_ledger_locks or locked_until of the business), if one of the ledger transactions was already canceled or is a cancelation itself, or if one of them was accrued by ledger transactions outside the posting.
     *     tags:
     *       - general-ledger
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the document
     *       - in: path
     *         name: ledger_transaction
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the ledger transaction to cancel
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             required: [ posting_date ]
     *             properties:
     *               posting_date:
     *                 type: string
     *                 format: date
     *                 description: posting date of the cancelation records
     *     responses:
     *       200:
     *         description: The added cancelation ledger transactions
     *       400:
     *         description: The ledger transaction cannot be canceled
     */
    api.post("/api/v1/documents/:id/ledger-transactions/:ledger_transaction/cancel", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "record", "general-ledger", await req.permissions.businessOf(Document, req.params.id), res);

            const doc = await Document.findOne({ _id: req.params.id }, "-thumbnail");
            const tx = doc?.ledger_transactions.id(req.params.ledger_transaction);
            if(!doc || !tx)
                return res.status(404).send({ error: "not found" });

            const posting_date = req.body?.posting_date;
            if(!doc.posted)
                return res.status(400).send({ error: "document is not posted" });
            if(!/^\d{4}-\d{2}-\d{2}$/.test(posting_date ?? "") || isNaN(new Date(posting_date)))
                return res.status(400).send({ error: "posting_date must be a date (YYYY-MM-DD)" });

            const lockedUntil = await getLockedUntil(doc.business, tx.alternate_ledger);
            if(lockedUntil && posting_date <= lockedUntil)
                return res.status(400).send({ error: `posting date must be after ${lockedUntil} (${tx.alternate_ledger ? `ledger ${tx.alternate_ledger}` : "business"} is locked until then)` });

            // the whole posting (same day and ledger) is reversed, as a single ledger transaction cannot be reversed on its own
            const sameDay = doc.ledger_transactions.filter(other => toDay(other.posting_date) === toDay(tx.posting_date) &&
                (other.alternate_ledger ?? null) === (tx.alternate_ledger ?? null));
            const canceled = new Set(await getCancelationRelatedIds(doc.business, sameDay.map(other => other._id)));

            // cancelations of other postings may have been posted on the same day, they are left as they are
            const posting = sameDay.filter(other => !canceled.has(other._id.toString()));
            const postingIds = posting.map(other => other._id.toString());

            if(canceled.has(tx._id.toString()))
                return res.status(400).send({ error: "posting was already canceled or is a cancelation itself" });
            if((await getAccruals(doc.business, postingIds)).some(id => !postingIds.includes(id)))
                return res.status(400).send({ error: "posting was accrued; cancel its accruals first" });

            const cancelations = posting.map(original =>
            {
                const { _id, deduplication_key: _key, open_item_allocations, posting_date: _date, amount, ...fields } = original.toObject({ getters: false });
                for(let field of [ "alternate_currency_amount", "alternate_currency2_amount" ])
                    if(fields[field] !== undefined)
                        fields[field] = negate(fields[field]);

                // what the original settled (e.g. a paid invoice) is open again, only the rest is settled with the original itself
                const reopened = (open_item_allocations ?? []).map(({ ledger_transaction, type, amount }) => ({ ledger_transaction, type, amount: negate(amount) }));
                const rest = -toCents(amount) - reopened.reduce((total, allocation) => total + toCents(allocation.amount), 0);
                return { ...fields, posting_date, amount: fromCents(-toCents(amount)),
                    open_item_allocations: [ ...reopened, { ledger_transaction: original._id, type: "cancelation", amount: fromCents(rest) } ] };
            });

            doc.ledger_transactions.push(...cancelations);
            await doc.save();
            res.send(doc.ledger_transactions.slice(-cancelations.length));

            App.callWebhooks("document.updated", { document_id: doc._id }, doc.owned_by);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/documents/{id}/ledger-transactions/{ledger_transaction}/accrue:
     *   post:
     *     summary: Accrue a ledger transaction linearly over a period of months
     *     description: Adds a neutralization of the ledger transaction against the given accrual account (tagged "accruals") on its posting date and distributes the amount linearly over the months of the period, posting a record against the accrual account on the last day of each month. All added ledger transactions reference the accrued ledger transaction by accrual_of. All posting dates must be after the date the ledger is locked until (alternate_ledger_locks or locked_until of the business).
     *     tags:
     *       - general-ledger
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the document
     *       - in: path
     *         name: ledger_transaction
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the ledger transaction to accrue
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             required: [ account, from, to ]
     *             properties:
     *               account:
     *                 type: string
     *                 description: ID of the intermediary accrual account (tagged "accruals")
     *               from:
     *                 type: string
     *                 description: first month of the period (YYYY-MM)
     *               to:
     *                 type: string
     *                 description: last month of the period (YYYY-MM), at least one month after from
     *     responses:
     *       200:
     *         description: The added accrual ledger transactions
     *       400:
     *         description: The ledger transaction cannot be accrued
     */
    api.post("/api/v1/documents/:id/ledger-transactions/:ledger_transaction/accrue", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "record", "general-ledger", await req.permissions.businessOf(Document, req.params.id), res);

            const doc = await Document.findOne({ _id: req.params.id }, "-thumbnail");
            const tx = doc?.ledger_transactions.id(req.params.ledger_transaction);
            if(!doc || !tx)
                return res.status(404).send({ error: "not found" });

            const { account, from, to } = req.body ?? {};
            if(!doc.posted)
                return res.status(400).send({ error: "document is not posted" });
            if(!monthRegex.test(from ?? "") || !monthRegex.test(to ?? "") || from >= to)
                return res.status(400).send({ error: "from and to must be months (YYYY-MM), to at least one month after from" });
            if(!mongoose.isValidObjectId(account))
                return res.status(400).send({ error: "account is required" });

            const accrualAccount = await LedgerAccount.findOne({ _id: account, business: doc.business, tags: "accruals" });
            if(!accrualAccount)
                return res.status(400).send({ error: "account must be an accrual account of the business" });
            if(accrualAccount._id.equals(tx.account))
                return res.status(400).send({ error: "ledger transaction is already posted on the accrual account" });

            const cents = toCents(tx.amount);
            if(!cents)
                return res.status(400).send({ error: "ledger transaction has no amount" });
            if(tx.accrual_of)
                return res.status(400).send({ error: "ledger transaction is an accrual itself" });
            if((await getAccruals(doc.business, [ tx._id ])).length)
                return res.status(400).send({ error: "ledger transaction was already accrued" });
            if((await getCancelationRelatedIds(doc.business, [ tx._id ])).length)
                return res.status(400).send({ error: "ledger transaction was canceled or is a cancelation itself" });

            const [ [ fromYear, fromMonth ], [ toYear, toMonth ] ] = [ from, to ].map(month => month.split("-").map(Number));
            if((toYear - fromYear) * 12 + toMonth - fromMonth >= 600)
                return res.status(400).send({ error: "period is too long" });

            // last days of the months within the period
            const monthEnds = [];
            for(let [ year, month ] = from.split("-").map(Number); `${year}-${String(month).padStart(2, "0")}` <= to; month == 12 ? (year++, month = 1) : month++)
                monthEnds.push(lastDayOfMonth(year, month));

            const lockedUntil = await getLockedUntil(doc.business, tx.alternate_ledger);
            const originalDay = toDay(tx.posting_date);
            if(lockedUntil && [ originalDay, ...monthEnds ].some(day => day <= lockedUntil))
                return res.status(400).send({ error: `posting dates must be after ${lockedUntil} (${tx.alternate_ledger ? `ledger ${tx.alternate_ledger}` : "business"} is locked until then)` });

            // pair of ledger transactions moving the given amount from the accrual account back to the original account (or vice versa)
            const common = { alternate_ledger: tx.alternate_ledger, accrual_of: tx._id };
            const pair = (posting_date, amountCents, text) => (
            [
                { ...common, posting_date, account: tx.account, override_default_cost_center: tx.override_default_cost_center, amount: fromCents(amountCents), text },
                { ...common, posting_date, account: accrualAccount._id, amount: fromCents(-amountCents), text }
            ]);

            // neutralize the original amount, then distribute it linearly; the last month takes the rounding difference
            const monthlyCents = Math.trunc(cents / monthEnds.length);
            const accruals = [ ...pair(originalDay, -cents, tx.text) ];
            monthEnds.forEach((day, i) => accruals.push(...pair(day,
                i < monthEnds.length - 1 ? monthlyCents : cents - monthlyCents * (monthEnds.length - 1),
                `${tx.text ?? ""} (${i + 1}/${monthEnds.length})`.trim())));

            doc.ledger_transactions.push(...accruals);
            await doc.save();
            res.send(doc.ledger_transactions.slice(-accruals.length));

            App.callWebhooks("document.updated", { document_id: doc._id }, doc.owned_by);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/documents/{id}/ledger-transactions/{ledger_transaction}/transfer:
     *   post:
     *     summary: Transfer an amount of a ledger transaction to another account
     *     description: Adds a pair of ledger transactions to the document on the given posting date, moving the given amount (by default the ledger transaction's amount) from its account to the given account. The ledger transaction on the original account holds an open item allocation of type transfer referencing the transferred ledger transaction; the one on the target account keeps its business partner, tax number and due date as a new open item. Fails if the posting date is not after the date the ledger is locked until (alternate_ledger_locks or locked_until of the business).
     *     tags:
     *       - general-ledger
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the document
     *       - in: path
     *         name: ledger_transaction
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the ledger transaction to transfer
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             required: [ account, posting_date ]
     *             properties:
     *               account:
     *                 type: string
     *                 description: ID of the ledger account to transfer the amount to
     *               posting_date:
     *                 type: string
     *                 format: date
     *                 description: posting date of the transfer records
     *               amount:
     *                 type: number
     *                 description: amount to transfer, with the sign of the ledger transaction's amount; defaults to the ledger transaction's amount
     *     responses:
     *       200:
     *         description: The added transfer ledger transactions
     *       400:
     *         description: The ledger transaction cannot be transferred
     */
    api.post("/api/v1/documents/:id/ledger-transactions/:ledger_transaction/transfer", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "record", "general-ledger", await req.permissions.businessOf(Document, req.params.id), res);

            const doc = await Document.findOne({ _id: req.params.id }, "-thumbnail");
            const tx = doc?.ledger_transactions.id(req.params.ledger_transaction);
            if(!doc || !tx)
                return res.status(404).send({ error: "not found" });

            const { account, posting_date, amount } = req.body ?? {};
            if(!doc.posted)
                return res.status(400).send({ error: "document is not posted" });
            if(!/^\d{4}-\d{2}-\d{2}$/.test(posting_date ?? "") || isNaN(new Date(posting_date)))
                return res.status(400).send({ error: "posting_date must be a date (YYYY-MM-DD)" });
            if(!mongoose.isValidObjectId(account))
                return res.status(400).send({ error: "account is required" });

            const targetAccount = await LedgerAccount.findOne({ _id: account, business: doc.business });
            if(!targetAccount)
                return res.status(400).send({ error: "account must be a ledger account of the business" });
            if(targetAccount._id.equals(tx.account))
                return res.status(400).send({ error: "ledger transaction is already posted on this account" });

            const lockedUntil = await getLockedUntil(doc.business, tx.alternate_ledger);
            if(lockedUntil && posting_date <= lockedUntil)
                return res.status(400).send({ error: `posting date must be after ${lockedUntil} (${tx.alternate_ledger ? `ledger ${tx.alternate_ledger}` : "business"} is locked until then)` });

            // no more than what is left can be transferred, e.g. of an invoice that is partially paid or was transferred before
            const openCents = await getOpenCents(doc.business, tx), cents = toCents(amount?.$numberDecimal ?? amount ?? openCents / 100);
            if(!openCents)
                return res.status(400).send({ error: "nothing of the ledger transaction is left to be transferred" });
            if(!cents)
                return res.status(400).send({ error: "amount must be a number other than zero" });
            if(Math.sign(cents) !== Math.sign(openCents) || Math.abs(cents) > Math.abs(openCents))
                return res.status(400).send({ error: `amount must not exceed what is left of the ledger transaction (${(openCents / 100).toFixed(2)})` });

            // the record on the original account settles the transferred one, the record on the target account continues it
            const common = { posting_date, alternate_ledger: tx.alternate_ledger, text: tx.text,
                override_business_partner: tx.override_business_partner, business_partner_tax_number: tx.business_partner_tax_number };
            const transfers = (
            [
                { ...common, account: tx.account, override_default_cost_center: tx.override_default_cost_center, amount: fromCents(-cents),
                    open_item_allocations: [ { ledger_transaction: tx._id, type: "transfer", amount: fromCents(-cents) } ] },
                { ...common, account: targetAccount._id, amount: fromCents(cents), due_date: tx.due_date }
            ]);

            doc.ledger_transactions.push(...transfers);
            await doc.save();
            res.send(doc.ledger_transactions.slice(-transfers.length));

            App.callWebhooks("document.updated", { document_id: doc._id }, doc.owned_by);
        }
        catch(x) { next(x) }
    });
};

module.exports.generalLedgerQuery = generalLedgerQuery;
