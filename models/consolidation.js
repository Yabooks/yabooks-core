const mongoose = require("../services/connector.js");
const { toCalendarDay, formatCalendarDay } = require("./document.js");
const { toDay, locksOf, lockedUntilOf, PeriodLockError } = require("../services/period-lock.js");
const { badRequest } = require("../services/sanitize.js");
const registerAuditLog = require("../services/audit-log.js");

// how a subsidiary is included in the consolidated balances of a parent business during a period (see services/consolidation.js):
// - full: its balances are added as a whole, minority interests are recorded in the consolidation ledger
// - proportional: the given share of its balances is added
// - equity: its balances are not added, the investment is adjusted in the consolidation ledger
// Consolidation entries are recorded as ledger transactions of the alternate ledger named by alternate_ledger. A change of the
// method or share is recorded as a further entry for the period after, so that the entries tell the history of the group.
const Consolidation = mongoose.model("Consolidation", (function()
{
    const schemaDefinition = (
    {
        parent: { type: mongoose.Schema.Types.ObjectId, ref: "Business", required: true },
        alternate_ledger: { type: String, required: true, trim: true }, // consolidation ledger, e.g. "Group"
        subsidiary: { type: mongoose.Schema.Types.ObjectId, ref: "Business", required: true },
        method: { type: String, enum: [ "full", "proportional", "equity" ], default: "full", required: true },
        share: { type: mongoose.Schema.Types.Decimal128, required: true }, // in percent, e.g. 80
        valid_from: { type: Date, required: true, get: formatCalendarDay, set: toCalendarDay },
        valid_to: { type: Date, get: formatCalendarDay, set: toCalendarDay } // last day, open ended if empty
    });

    const schema = new mongoose.Schema(schemaDefinition, { id: false, toJSON: { getters: true }, autoIndex: false });
    schema.index({ parent: 1, alternate_ledger: 1, subsidiary: 1, valid_from: 1 });
    schema.index({ subsidiary: 1 });

    schema.pre("save", async function()
    {
        const before = this.isNew ? null : await this.constructor.findOne({ _id: this._id }).lean();
        await assertConsistent(this.constructor, this.toObject({ getters: false }), before);
        await assertPeriodLock(before, this.toObject({ getters: false }));
    });

    // the rules need the whole entry, so every other way of writing is refused instead of bypassing them
    const refuse = async () => { throw new PeriodLockError("consolidations can only be changed by save() and deleteOne() of a single record"); };

    // deleteOne() of a record is run by mongoose as a query for its _id, so other filters are refused
    schema.pre("deleteOne", { document: false, query: true }, async function()
    {
        const filter = this.getFilter();
        if(Object.keys(filter).join() !== "_id")
            return await refuse();

        const before = await this.model.findOne(filter).lean();
        if(before)
            await assertPeriodLock(before, null);
    });

    schema.pre([ "updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace", "deleteMany",
        "findOneAndDelete" ], { document: false, query: true }, refuse);
    schema.pre("insertMany", refuse);

    registerAuditLog(schema, "Consolidation");
    return schema;
})());

Consolidation.bulkWrite = async function()
{
    throw new PeriodLockError("bulk writes of consolidations are not supported, as they would bypass the period lock");
};

// throws an error with status 400 unless an entry is valid by itself and fits the other ones of its consolidation ledger
async function assertConsistent(model, entry, before)
{
    for(let field of before ? [ "parent", "alternate_ledger", "subsidiary" ] : [])
        if(String(before[field]) !== String(entry[field]))
            throw badRequest(`${field} of a consolidation cannot be changed, create another one instead`);

    const share = parseFloat(entry.share);
    if(!(share > 0 && share <= 100))
        throw badRequest("share must be a percentage above 0 and up to 100", { code: "invalid-share" });

    if(entry.valid_to && entry.valid_to < entry.valid_from)
        throw badRequest("valid_to must not be before valid_from", { code: "invalid-period" });

    const others = await model.find({ _id: { $ne: entry._id }, alternate_ledger: entry.alternate_ledger }).lean();

    const overlapping = others.find(other => String(other.parent) === String(entry.parent) && String(other.subsidiary) === String(entry.subsidiary) &&
        (!entry.valid_to || other.valid_from <= entry.valid_to) && (!other.valid_to || other.valid_to >= entry.valid_from));
    if(overlapping)
        throw badRequest(`the subsidiary is already consolidated from ${toDay(overlapping.valid_from)}${overlapping.valid_to ? ` until ${toDay(overlapping.valid_to)}` : ""}`,
            { code: overlapping.valid_to ? "overlapping" : "overlapping.open-ended", valid_from: toDay(overlapping.valid_from), valid_to: toDay(overlapping.valid_to) });

    // the parent must not be a (direct or indirect) subsidiary of its own subsidiary, whatever the period
    const reachable = new Set([ String(entry.subsidiary) ]);
    for(let business of reachable) // also visits the businesses added while iterating
        for(let other of others)
            if(String(other.parent) === business)
                reachable.add(String(other.subsidiary));

    if(reachable.has(String(entry.parent)))
        throw badRequest("a business cannot be consolidated into itself, neither directly nor indirectly", { code: "circular" });
}

// what an entry states about the days up to and including lockedUntil, comparable as string; null if nothing
const lockedStateOf = (entry, lockedUntil) =>
{
    if(!entry || toDay(entry.valid_from) > lockedUntil)
        return null;

    // an entry ending on the last locked day or later (or never) states the same about the locked period
    const end = toDay(entry.valid_to);
    return JSON.stringify([ entry.method, parseFloat(entry.share), toDay(entry.valid_from), end && end < lockedUntil ? end : null ]);
};

// throws a PeriodLockError if changing an entry from `before` to `after` (null: does not exist) alters the period the
// consolidation ledger of the parent business is locked for; this cannot be overruled other than by unlocking the ledger
async function assertPeriodLock(before, after)
{
    const { Business } = require("./business.js"), { parent, alternate_ledger } = before ?? after;
    const lockedUntil = lockedUntilOf(locksOf(await Business.findOne({ _id: parent }, "locked_until alternate_ledger_locks").lean()), alternate_ledger);

    if(lockedUntil && lockedStateOf(before, lockedUntil) !== lockedStateOf(after, lockedUntil))
        throw new PeriodLockError(`the consolidation of a period cannot be changed while ledger ${alternate_ledger} of the parent business is locked (until ${lockedUntil})`,
            { code: "period-locked", alternate_ledger, locked_until: lockedUntil });
}

module.exports = { Consolidation };
