const mongoose = require("../services/connector.js"), path = require("node:path"), fs = require("node:fs").promises;
const { classifications, DEFAULT_CLASSIFICATION } = require("../services/classifications.js");
const { randomUUID: uuid } = require("crypto"), os = require("os");
const { locksOf, assertChangeAllowed, classifyPath, PeriodLockError } = require("../services/period-lock.js");
const { assertReferences, assertBalanced } = require("../services/document-references.js");
const registerAuditLog = require("../services/audit-log.js");

// document dates and posting dates are calendar days without time zone, stored as midnight UTC: strings are taken by the
// calendar day written at their start (any time and time zone designator are ignored), Date objects and timestamps (e.g.
// Date.now) by their calendar day in the server's time zone, unless they already are midnight UTC
const toCalendarDay = (date) =>
{
    if(date === null || date === undefined || date === "")
        return date;

    if(typeof date === "string")
    {
        const day = /^\s*(\d{4}-\d{2}-\d{2})/.exec(date)?.[1];
        date = day ? new Date(`${day}T00:00:00Z`) : new Date(date);
    }
    else if(typeof date === "number")
        date = new Date(date);

    if(!(date instanceof Date) || isNaN(date) || date.getTime() % 86400000 === 0)
        return date;

    return new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
};

// date query parameter (e.g. from or until) as calendar day, comparable with posting dates as stored; responds with 400 if invalid
const calendarDayParameter = (value, name) =>
{
    const day = typeof value === "string" ? toCalendarDay(value) : null;
    if(!(day instanceof Date) || isNaN(day))
        throw Object.assign(new Error(`${name} must be a date (YYYY-MM-DD)`), { statusCode: 400 });
    return day;
};

// calendar day as "YYYY-MM-DD"
const formatCalendarDay = (date) => date instanceof Date && !isNaN(date) ? date.toISOString().slice(0, 10) : date ?? null;

// open item allocation, held by the ledger transaction that settles another one: the holder is the payment, discount, transfer
// or cancelation (depending on type) of the ledger transaction referenced by ledger_transaction; amount carries the holder's sign,
// is deducted from the holder's open amount and added to the referenced ledger transaction's open amount
const OpenItemAllocation = (function()
{
    const schemaDefinition = (
    {
        ledger_transaction: { type: mongoose.Schema.Types.ObjectId, ref: "LedgerTransaction", required: true }, // the tx being paid or canceled
        type: { type: String, enum: [ "cancelation", "transfer", "discount", "payment" ], required: true },
        amount: { type: mongoose.Schema.Types.Decimal128, required: true }
    });

    let schema = new mongoose.Schema(schemaDefinition, { id: false });
    schema.path("ledger_transaction").index(true);
    schema.path("type").index({ sparse: true }); // e.g. to find cancelations of a business without reading all its documents
    return schema;
})();

// ledger transaction schema
const LedgerTransaction = (function()
{
    const schemaDefinition = (
    {
        posting_date: { type: Date, required: true, default: Date.now, get: formatCalendarDay, set: toCalendarDay },
        alternate_ledger: { type: String },

        account: { type: mongoose.Schema.Types.ObjectId, ref: "LedgerAccount" }, // required, but not enforced on model level to allow drafts
        override_default_cost_center: { type: mongoose.Schema.Types.ObjectId, ref: "CostCenter", required: false },

        amount: { type: mongoose.Schema.Types.Decimal128, required: true, default: 0 },
        text: { type: String },
        asset: { type: mongoose.Schema.Types.ObjectId, ref: "Asset", required: false },
        asset_alteration: { type: String, enum: [ "acquisition", "depreciation", "disposal", null ], required: false }, // required if asset is referenced
        accrual_of: { type: mongoose.Schema.Types.ObjectId, ref: "LedgerTransaction", required: false }, // this ledger transaction is an accrual of the referenced (accrued) one
        data: mongoose.Schema.Types.Mixed,
        deduplication_key: { type: String, index: { unique: true, sparse: true }, default: _ => `${os.hostname()}_${uuid()}` }, // sparse: documents without ledger transactions have none

        alternate_currency: { type: String },
        alternate_currency_amount: { type: mongoose.Schema.Types.Decimal128 },
        alternate_currency2: { type: String },
        alternate_currency2_amount: { type: mongoose.Schema.Types.Decimal128 },

        tax_code: String, // references the "code" of a tax code
        tax_code_base: String, // references the "code" of a tax code
        tax_sub_code: String,
        tax_sub_code_base: String,
        tax_percent: mongoose.Schema.Types.Decimal128,

        override_business_partner:  { type: mongoose.Schema.Types.ObjectId, ref: "Identity", required: false },
        business_partner_tax_number: String, // VAT number, TIN, etc used by the business partner

        due_date: Date,
        open_item_allocations: [ OpenItemAllocation ]
    });

    let schema = new mongoose.Schema(schemaDefinition, { id: false, toJSON: { getters: true } });
    schema.path("alternate_ledger").index(true);
    schema.path("amount").index(true);
    schema.path("account").index(true);
    schema.path("tax_code").index(true);
    schema.path("tax_code_base").index(true);
    schema.path("tax_sub_code").index(true);
    schema.path("override_business_partner").index(true);
    schema.path("business_partner_tax_number").index(true);
    schema.path("due_date").index(true);
    schema.path("open_item_allocations").index(true);

    // sparse, as only few ledger transactions reference an asset or an accrued ledger transaction
    schema.path("asset").index({ sparse: true }); // ledger and book value of an asset
    schema.path("accrual_of").index({ sparse: true }); // accruals of a ledger transaction
    schema.index({ _id: 1 }); // ledger transactions settled by open item allocations, e.g. for their posting date
    return schema;
})();

// make sure there cannot be a debit/credit difference on ledger transactions
const debitCreditValidation = function(transactions)
{
    const val = (field) => this[field] ?? this?._update?.$set?.[field];
    const num = (dec) => parseFloat(dec?.$numberDecimal ?? dec.toString()), day = (iso) => iso.split("T")[0];

    const posted = val("posted");

    if(typeof posted !== "boolean")
        throw new Error(`validation failed: could not determine posting status`);

    if(posted) // make sure that debit and credit balances are the same for each posting date once posted
    {
        let totals = {};

        for(let tx of transactions)
        {
            let context = `${day(tx.posting_date)}|${tx.alternate_ledger ?? "default"}`;

            if(!tx.account)
                return false;

            if(!totals[context])
                totals[context] = 0;

            totals[context] += num(tx.amount);
        }

        // compared in cents, as the floating point sum of e.g. 10 and -9.99 is slightly below .01
        for(let context in totals)
            if(Math.round(totals[context] * 100) !== 0)
                return false;
    }

    return true;
};

const assetValidation = function(transactions)
{
    for(let tx of transactions)
        if(tx.asset && !tx.asset_alteration || !tx.asset && tx.asset_alteration)
            return false;

    return true;
};

const noTaxOnAlternateLedgerValidation = function(transactions)
{
    for(let tx of transactions)
        if(tx.alternate_ledger)
            if(tx.tax_code || tx.tax_code_base || tx.tax_sub_code)
                return false;

    return true;
};

// enforces the period lock of businesses (see services/period-lock.js) on every way a document can be written through this model
// along with the rules on posted documents and references to other records (see services/document-references.js)
const registerPeriodLock = (schema) =>
{
    const { Business } = require("./business.js");

    // locks of businesses, looked up once per write operation
    const lockLookup = () =>
    {
        const cache = new Map();
        return (business) =>
        {
            if(!cache.has(String(business)))
                cache.set(String(business), Business.findOne({ _id: business }, "locked_until alternate_ledger_locks").lean().then(locksOf));
            return cache.get(String(business));
        };
    };

    const fieldsOfState = [ "business", "posted", "ledger_transactions", "cost_transactions" ], projection = fieldsOfState.join(" ");
    const stateOf = (doc) => doc && { business: doc.business, posted: doc.posted === true,
        ledger_transactions: doc.ledger_transactions ?? [], cost_transactions: doc.cost_transactions ?? [] };

    // everything that has to hold for a document being inserted (before is null) or changed
    const assertAllowed = async (before, after, getLocks, changesLedger = true) =>
    {
        await assertChangeAllowed(before, after, getLocks);
        if(after.posted && (changesLedger || !before?.posted))
            assertBalanced(after);
        await assertReferences(before, after);
    };

    // state of not yet cast input (update payloads, documents to insert) as it would be stored, i.e. after setters and casting
    const castState = (model, input) =>
    {
        const fields = {};
        for(let field of fieldsOfState)
            if(input?.[field] !== undefined)
                fields[field] = input[field];

        const doc = new model(fields);
        const error = doc.validateSync(fieldsOfState);
        if(error && Object.values(error.errors ?? {}).some(e => e.name === "CastError"))
            throw error;

        return stateOf(doc.toObject({ getters: false }));
    };

    // inserting or updating a single document
    schema.pre("save", async function()
    {
        const before = this.isNew ? null : await this.constructor.findOne({ _id: this._id }, projection).lean();
        await assertAllowed(stateOf(before), stateOf(this.toObject({ getters: false })), lockLookup(), this.isNew || this.isModified("ledger_transactions"));
    });

    schema.pre("insertMany", async function(docs)
    {
        const getLocks = lockLookup();
        for(let doc of [].concat(docs ?? []))
            await assertAllowed(null, castState(this, doc), getLocks);
    });

    // updates by query: the resulting state is derived from posted, business and ledger_transactions being replaced as a whole;
    // partial changes of GL signature relevant fields are only accepted for documents that are neither posted before nor after
    schema.pre([ "updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace" ], { document: false, query: true }, async function()
    {
        const update = this.getUpdate() ?? {};
        const isReplacement = [ "replaceOne", "findOneAndReplace" ].includes(this.op);

        const whole = {}; // replaced top level fields: posted, business, ledger_transactions, cost_transactions
        const parts = []; // changes of single cost or ledger transactions: [ field, position, values ]
        let partial = false;

        for(let [ key, value ] of Object.entries(update))
        {
            const operator = key.startsWith("$") ? key : null;
            const fields = operator ? Object.entries(value ?? {}) : [ [ key, value ] ];

            for(let [ path, fieldValue ] of fields)
            {
                const kind = path === "cost_transactions" ? "whole" : classifyPath(path);
                if(kind === "whole" && (!operator || operator === "$set" || operator === "$setOnInsert"))
                    whole[path] = fieldValue;
                else if(kind && path !== "cost_transactions")
                    partial = true;
                else if(!operator || operator === "$set") // e.g. cost_transactions.0.cost_center
                {
                    const [ , root, position, field ] = /^(cost_transactions|ledger_transactions)\.(\d+)(?:\.(\w+))?$/.exec(path) ?? [];
                    if(root)
                        parts.push([ root, position, field ? { [field]: fieldValue } : fieldValue ]);
                }
            }
        }

        if(!isReplacement && !partial && !parts.length && !Object.keys(whole).length)
            return; // nothing relevant to the ledger is changed

        const getLocks = lockLookup();
        const matches = await this.model.find(this.getFilter(), projection).lean();
        const affected = [ "updateOne", "findOneAndUpdate", "replaceOne", "findOneAndReplace" ].includes(this.op) ? matches.slice(0, 1) : matches;

        // unchanged fields are taken over as stored, replaced ones as they would be stored
        const resultingState = (before) =>
        {
            const replaced = castState(this.model, isReplacement ? { business: before?.business, ...update } : whole);
            const has = (field) => isReplacement || whole[field] !== undefined;

            const list = (field) =>
            {
                const result = has(field) ? replaced[field] : [ ...before?.[field] ?? [] ];
                for(let [ root, position, values ] of parts)
                    if(root === field)
                        result.splice(Math.min(position, result.length), 1, { ...result[position], ...values });
                return result;
            };

            return {
                business: has("business") ? replaced.business : before?.business,
                posted: has("posted") ? replaced.posted : before?.posted === true,
                ledger_transactions: list("ledger_transactions"),
                cost_transactions: list("cost_transactions")
            };
        };

        if(!affected.length && this.getOptions().upsert)
            return await assertAllowed(null, castState(this.model, { ...this.getFilter(), ...whole }), getLocks);

        for(let before of affected)
        {
            const after = resultingState(before);

            if(partial && (before.posted || after.posted))
                throw new PeriodLockError("posted documents only accept posted, business and ledger_transactions as a whole (e.g. via $set) when changing their ledger transactions");

            await assertAllowed(stateOf(before), after, getLocks, isReplacement || whole.ledger_transactions !== undefined);
        }
    });

    // deleting documents, including doc.deleteOne(), which mongoose runs as a query for the document's _id
    schema.pre([ "deleteOne", "deleteMany", "findOneAndDelete" ], { document: false, query: true }, async function()
    {
        const getLocks = lockLookup();
        const matches = await this.model.find(this.getFilter(), "business posted ledger_transactions").lean();
        const affected = this.op === "deleteMany" ? matches : matches.slice(0, 1);

        for(let before of affected)
            await assertChangeAllowed(stateOf(before), null, getLocks);
    });
};

// cost transaction schema
const CostTransaction = (function()
{
    const schemaDefinition = (
    {
        posting_date: { type: Date, required: true, default: Date.now, get: formatCalendarDay, set: toCalendarDay },
        cost_center: { type: mongoose.Schema.Types.ObjectId, ref: "CostCenter", required: true },
        is_budget: { type: Boolean, required: true, default: false },
        value: { type: mongoose.Schema.Types.Decimal128, required: true, default: 0 },
        quantity: mongoose.Schema.Types.Decimal128, // in the unit of the cost center, e.g. pieces, hours or kilograms
        text: String
    });

    let schema = new mongoose.Schema(schemaDefinition, { id: false, toJSON: { getters: true } });
    schema.path("cost_center").index(true);
    schema.path("is_budget").index(true);
    return schema;
})();

// document schema
const Document = mongoose.model("Document", (function()
{
    const schemaDefinition = (
    {
        business: { type: mongoose.Schema.Types.ObjectId, ref: "Business" }, // optional for global app config only
        posted: { type: Boolean, required: true, default: false },

        type: String,
        date: { type: Date, get: formatCalendarDay, set: toCalendarDay },
        internal_reference: String,

        external_reference: String,
        business_partner: { type: mongoose.Schema.Types.ObjectId, ref: "Identity" },

        name: String,
        mime_type: String,
        uri: String,
        search_text: String,
        thumbnail: Buffer,
        tags: [ String ],
        data: mongoose.Schema.Types.Mixed,

        ledger_transactions: [ LedgerTransaction ],
        cost_transactions: [ CostTransaction ],

        classification: { type: String, enum: classifications, default: DEFAULT_CLASSIFICATION },
        created_by: { type: mongoose.Schema.Types.ObjectId, ref: "User" }, // may be null if document was created by an app
        last_updated_by: { type: mongoose.Schema.Types.ObjectId, ref: "User" }, // may be null if document was updated by an app
        owned_by: { type: mongoose.Schema.Types.ObjectId, ref: "App" }
    });

    const schema = new mongoose.Schema(schemaDefinition, { id: false, timestamps: { updatedAt: "last_updated_at" }, toJSON: { getters: true }, autoIndex: false,
        optimisticConcurrency: true }); // saving fails with a VersionError if the document has been changed in the meantime
    schema.path("ledger_transactions").validate(debitCreditValidation, "debit credit difference");
    // TODO check if tax codes are valid
    schema.path("ledger_transactions").validate(assetValidation, "asset_alteration must be set iff asset is mentioned");
    schema.path("ledger_transactions").validate(noTaxOnAlternateLedgerValidation, "may not record withholding tax on alternate ledger only");
    schema.index({ business: 1, _id: 1 }); // documents of a business in their default order
    schema.path("type").index(true);
    schema.path("internal_reference").index(true);
    schema.path("external_reference").index(true);
    schema.path("business_partner").index(true);
    schema.path("mime_type").index(true);
    schema.path("search_text").index(true);
    schema.path("tags").index(true);
    schema.path("posted").index(true);

    // documents of a business by date (e.g. the document list sorted by date), and the ledger transactions of a business
    // in a period (e.g. tax reports of a month), without reading all documents of the business
    schema.index({ business: 1, date: -1, _id: -1 }); // _id as in the definite order of paginated requests
    schema.index({ business: 1, posted: 1, "ledger_transactions.posting_date": 1 });
    // an app has a single configuration database, which does not belong to any business
    schema.index({ owned_by: 1 }, { unique: true, name: "app_config", partialFilterExpression: { type: "app config", business: null, owned_by: { $exists: true } } });
    registerPeriodLock(schema);
    registerAuditLog(schema, "Document", { redact: [ "thumbnail" ] }); // thumbnail is a binary blob, not meaningful in an audit trail
    return schema;
})());

const DocumentVersion = mongoose.model("DocumentVersion", (function()
{
    const schemaDefinition = (
    {
        document: { type: mongoose.Schema.Types.ObjectId, ref: "Document", required: true },
        invalidated_by: { type: mongoose.Schema.Types.ObjectId, ref: "User" }, // may be null if document was updated by an app
        mime_type: String, // mime type of the document at the time of archiving
        size: Number,
        by_annotation: Boolean, // whether the version was replaced by drawing on it
        bytes: Buffer // only of versions archived before they were stored as files, as records are limited to 16 MB
    });

    const schema = new mongoose.Schema(schemaDefinition, { id: false, timestamps: { updatedAt: "last_updated_at" }, autoIndex: false });
    schema.path("document").index(true);
    registerAuditLog(schema, "DocumentVersion", { redact: [ "bytes" ] }); // bytes is the archived binary content, not meaningful in an audit trail
    return schema;
})());

// directed relationship between two documents, e.g. "credit note of" or "delivery note of"; read as "from <type> to",
// comparable to the relationship between identities
const DocumentLink = mongoose.model("DocumentLink", (function()
{
    const schemaDefinition = (
    {
        from: { type: mongoose.Schema.Types.ObjectId, ref: "Document", required: true },
        to: { type: mongoose.Schema.Types.ObjectId, ref: "Document", required: true },
        type: { type: String, required: true },
        icon: String, // unicode emoji
        data: mongoose.Schema.Types.Mixed
    });

    const schema = new mongoose.Schema(schemaDefinition, { id: false, timestamps: { updatedAt: "last_updated_at" }, autoIndex: false });
    schema.path("from").index(true);
    schema.path("to").index(true);
    schema.path("type").index(true);
    registerAuditLog(schema, "DocumentLink");
    return schema;
})());

Document.getStorageLocation = function(id)
{
    return path.join(process.env.persistent_data_dir || "./data", `document_${id}`);
};

Document.hasCurrentVersion = async function(id)
{
    const doesFileExist = async path => !!(await fs.access(path).then(() => true).catch(() => false));
    return await doesFileExist(Document.getStorageLocation(id));
};

Document.readCurrentVersion = async function(id)
{
    return await fs.readFile(Document.getStorageLocation(id));
};

Document.archiveCurrentVersion = async function(id, { by_annotation } = {}, invalidated_by = require("../services/audit-context.js").getActor().user_id)
{
    const mime_type = (await Document.findOne({ _id: id }, "mime_type").lean())?.mime_type;
    const version = new DocumentVersion({ document: id, mime_type, invalidated_by, by_annotation });
    const file = DocumentVersion.getStorageLocation(version._id);

    try { await fs.copyFile(Document.getStorageLocation(id), file); }
    catch(x)
    {
        if(x?.code === "ENOENT")
            return null; // no current version exists
        throw x;
    }

    try
    {
        version.size = (await fs.stat(file)).size;
        await version.save();
        return version._id;
    }
    catch(x)
    {
        await fs.unlink(file).catch(() => {});
        throw x;
    }
};

// drawings are saved stroke by stroke; the version from before a user started drawing suffices, unless there was a break or
// the file was replaced or drawn on by someone else in between
const DRAWING_BREAK = 10 * 60 * 1000;

Document.archiveBeforeAnnotation = async function(id)
{
    const user = require("../services/audit-context.js").getActor().user_id;
    const last = await DocumentVersion.findOne({ document: id }, "by_annotation invalidated_by createdAt").sort({ _id: -1 }).lean();
    const continues = user && last?.by_annotation && String(last.invalidated_by) === String(user) && Date.now() - last.createdAt < DRAWING_BREAK;
    return continues ? last._id : await Document.archiveCurrentVersion(id, { by_annotation: true });
};

DocumentVersion.getStorageLocation = (id) => path.join(process.env.persistent_data_dir || "./data", `document_version_${id}`);

/** binary content of an archived version */
DocumentVersion.read = async function(version)
{
    return version.bytes ? Buffer.from(version.bytes.buffer ?? version.bytes) : await fs.readFile(DocumentVersion.getStorageLocation(version._id));
};

/** deletes the versions matching the filter along with their files; returns how many there were */
DocumentVersion.deleteCompletely = async function(filter)
{
    const versions = await DocumentVersion.find(filter, "_id").lean();
    for(let { _id } of versions)
    {
        await DocumentVersion.deleteOne({ _id });
        await fs.unlink(DocumentVersion.getStorageLocation(_id)).catch(x =>
        {
            if(x?.code !== "ENOENT") // versions in the database have no file
                require("../services/logger.js").Logger.log("error", `could not delete file of document version ${_id}`, x?.message || x);
        });
    }
    return versions.length;
};

Document.overwriteCurrentVersion = async function(id, data)
{
    await fs.writeFile(Document.getStorageLocation(id), data);
};

Document.deleteFromDisk = async function(id)
{
    await fs.unlink(Document.getStorageLocation(id));
};

// bulk writes bypass all middleware, and thus the period lock
Document.bulkWrite = async function()
{
    throw new PeriodLockError("bulk writes of documents are not supported, as they would bypass the period lock");
};

module.exports = { Document, DocumentVersion, DocumentLink, LedgerTransaction, toCalendarDay, formatCalendarDay, calendarDayParameter };
